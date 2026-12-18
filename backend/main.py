import os
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

import io
import re
import csv
import json
import sqlite3
from typing import Optional, List, Tuple
from fastapi import FastAPI, UploadFile, File, HTTPException, Depends, Header, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from dotenv import load_dotenv
from supabase import create_client, Client
from google import genai
from google.genai import types
from fastembed import TextEmbedding
from pypdf import PdfReader
import docx
import openpyxl

load_dotenv()

SUPABASE_URL = os.environ["SUPABASE_URL"]
SUPABASE_SERVICE_ROLE_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
GEMINI_API_KEY = os.environ["GEMINI_API_KEY"]

supabase: Client = create_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
ai_client = genai.Client(api_key=GEMINI_API_KEY)

# Lightweight quantized ONNX model (384-dim, CPU-friendly, zero API limits)
embedding_model = TextEmbedding(model_name="BAAI/bge-small-en-v1.5")

app = FastAPI(title="DocuMind Hybrid RAG + SQL API", version="2.0.0")

frontend_url = os.getenv("FRONTEND_URL", "").strip().rstrip("/")
allowed_origins = [
    "http://localhost:3000",
    "https://docu-read.vercel.app",
]
if frontend_url and frontend_url not in allowed_origins:
    allowed_origins.append(frontend_url)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)

TABULAR_EXTS = {"xlsx", "xlsm", "csv"}
UNSTRUCTURED_EXTS = {"pdf", "docx", "txt"}
STORAGE_BUCKET = "spreadsheets"


# --- Auth Helper ---
def get_current_user_id(authorization: str = Header(...)) -> str:
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Invalid authorization header")
    token = authorization.split(" ", 1)[1]
    try:
        user_res = supabase.auth.get_user(token)
        if not user_res or not user_res.user:
            raise HTTPException(status_code=401, detail="Invalid or expired token")
        return user_res.user.id
    except Exception:
        raise HTTPException(status_code=401, detail="Authentication failed")


# --- Local ONNX Embedding Helper ---
def embed_texts(texts: List[str]) -> List[List[float]]:
    vectors = list(embedding_model.embed(texts))
    return [v.tolist() for v in vectors]


# --- Unstructured Text Extraction & Chunking ---
def extract_unstructured_pages(file_bytes: bytes, ext: str) -> List[dict]:
    pages = []
    if ext == "pdf":
        reader = PdfReader(io.BytesIO(file_bytes))
        for idx, page in enumerate(reader.pages, start=1):
            text = (page.extract_text() or "").strip()
            if text:
                pages.append({"page_number": idx, "text": text})
    elif ext == "docx":
        doc = docx.Document(io.BytesIO(file_bytes))
        full_text = "\n".join(p.text for p in doc.paragraphs if p.text.strip())
        if full_text:
            pages.append({"page_number": 1, "text": full_text})
    elif ext == "txt":
        text = file_bytes.decode("utf-8", errors="ignore").strip()
        if text:
            pages.append({"page_number": 1, "text": text})

    if not pages:
        raise ValueError("No readable text found in document.")
    return pages


def chunk_pages(pages: List[dict], chunk_size: int = 1200, overlap: int = 200) -> List[dict]:
    chunks = []
    chunk_index = 0
    for page in pages:
        text = page["text"]
        start = 0
        while start < len(text):
            end = start + chunk_size
            piece = text[start:end].strip()
            if piece:
                chunks.append({
                    "content": piece,
                    "page_number": page["page_number"],
                    "chunk_index": chunk_index,
                })
                chunk_index += 1
            start += chunk_size - overlap
    return chunks


# --- Tabular (Excel/CSV) -> In-Memory SQLite Helpers ---
def sanitize_identifier(name: str, fallback: str) -> str:
    clean = re.sub(r"[^a-zA-Z0-9_]", "_", str(name or "").strip())
    clean = re.sub(r"_+", "_", clean).strip("_")
    if not clean or clean[0].isdigit():
        clean = f"{fallback}_{clean}" if clean else fallback
    return clean.lower()


def coerce_cell(val):
    if val is None:
        return None
    if isinstance(val, (int, float)):
        return val
    s = str(val).strip()
    if s == "":
        return None
    # Strip common currency/comma formatting for numeric CSV columns
    numeric_candidate = s.replace(",", "").replace("$", "").replace("₹", "")
    try:
        return int(numeric_candidate)
    except ValueError:
        try:
            return float(numeric_candidate)
        except ValueError:
            return s


def load_tabular_to_sqlite(file_bytes: bytes, ext: str, filename: str) -> Tuple[sqlite3.Connection, str]:
    conn = sqlite3.connect(":memory:")
    cur = conn.cursor()
    schema_lines = [f"Spreadsheet File: {filename}"]

    sheets: List[Tuple[str, List[list]]] = []
    if ext in ("xlsx", "xlsm"):
        wb = openpyxl.load_workbook(io.BytesIO(file_bytes), data_only=True, read_only=True)
        for sheet_name in wb.sheetnames:
            ws = wb[sheet_name]
            rows = [list(r) for r in ws.iter_rows(values_only=True)]
            if rows:
                sheets.append((sheet_name, rows))
        wb.close()
    elif ext == "csv":
        decoded = file_bytes.decode("utf-8", errors="ignore")
        rows = list(csv.reader(io.StringIO(decoded)))
        if rows:
            sheets.append(("data", rows))

    if not sheets:
        raise ValueError("Spreadsheet contains no readable rows.")

    used_tables = set()
    for s_idx, (raw_name, rows) in enumerate(sheets, start=1):
        table_name = sanitize_identifier(raw_name, f"sheet_{s_idx}")
        while table_name in used_tables:
            table_name = f"{table_name}_{s_idx}"
        used_tables.add(table_name)

        raw_headers = rows[0]
        seen_cols = set()
        cols = []
        for c_idx, h in enumerate(raw_headers, start=1):
            col = sanitize_identifier(h, f"col_{c_idx}")
            while col in seen_cols:
                col = f"{col}_{c_idx}"
            seen_cols.add(col)
            cols.append(col)

        data_rows = []
        for row in rows[1:]:
            if not any(cell is not None and str(cell).strip() != "" for cell in row):
                continue
            padded = list(row[: len(cols)]) + [None] * max(0, len(cols) - len(row))
            data_rows.append([coerce_cell(c) for c in padded])

        col_defs = ", ".join(f'"{c}"' for c in cols)
        cur.execute(f'CREATE TABLE "{table_name}" ({col_defs})')
        if data_rows:
            placeholders = ", ".join(["?"] * len(cols))
            cur.executemany(f'INSERT INTO "{table_name}" VALUES ({placeholders})', data_rows)

        sample_preview = data_rows[:3]
        schema_lines.append(
            f"Table `{table_name}` ({len(data_rows)} rows) | Columns: {', '.join(cols)}\n"
            f"Sample rows: {json.dumps(sample_preview, default=str)}"
        )

    conn.commit()
    return conn, "\n\n".join(schema_lines)


def validate_readonly_sql(sql: str) -> str:
    cleaned = re.sub(r"^```(?:sql)?\s*|\s*```$", "", sql.strip(), flags=re.IGNORECASE).strip()
    cleaned = cleaned.rstrip(";").strip()
    upper = cleaned.upper()
    if ";" in cleaned:
        raise ValueError("Multiple SQL statements are not allowed.")
    if re.search(r"\b(DROP|DELETE|INSERT|UPDATE|ALTER|ATTACH|DETACH|PRAGMA|CREATE|REPLACE|VACUUM)\b", upper):
        raise ValueError("Blocked unsafe SQL keyword.")
    if not (upper.startswith("SELECT") or upper.startswith("WITH")):
        raise ValueError("Generated SQL is not a read-only SELECT query.")
    forbidden = ["DROP ", "DELETE ", "INSERT ", "UPDATE ", "ALTER ", "ATTACH ", "PRAGMA ", "CREATE "]
    if any(word in upper for word in forbidden):
        raise ValueError("Blocked unsafe SQL keyword.")
    return cleaned


def run_tabular_analytics(doc_row: dict, query: str) -> Tuple[str, List[dict], int]:
    file_bytes = supabase.storage.from_(STORAGE_BUCKET).download(doc_row["storage_path"])
    conn, schema_summary = load_tabular_to_sqlite(file_bytes, doc_row["file_type"], doc_row["file_name"])

    try:
        # 1. Ask Gemini to generate read-only SQLite SQL
        sql_prompt = (
            f"You are an expert SQLite data analyst.\n"
            f"Given the database schema below, write ONE valid SQLite SELECT query to answer the user's question.\n"
            f"Rules:\n"
            f"- Return ONLY the raw SQL query with no markdown or explanation.\n"
            f"- Use exact table and column names wrapped in double quotes.\n"
            f"- Always include LIMIT 50 unless returning a single aggregate row.\n\n"
            f"Schema:\n{schema_summary}\n\n"
            f"User Question: {query}"
        )
        sql_res = ai_client.models.generate_content(
            model="gemini-3.5-flash-lite",
            contents=sql_prompt,
            config=types.GenerateContentConfig(temperature=0.0),
        )
        tokens_used = getattr(sql_res.usage_metadata, "total_token_count", 0) or 0
        sql_query = validate_readonly_sql(sql_res.text or "")

        # 2. Execute SQL query in-memory
        cur = conn.cursor()
        cur.execute(sql_query)
        col_names = [desc[0] for desc in cur.description] if cur.description else []
        rows = cur.fetchmany(50)
        result_dicts = [dict(zip(col_names, r)) for r in rows]

        # 3. Synthesize clear business answer
        answer_prompt = (
            f"User Question: {query}\n"
            f"File: {doc_row['file_name']}\n"
            f"Executed SQL: {sql_query}\n"
            f"Query Results ({len(result_dicts)} rows): {json.dumps(result_dicts, default=str)}\n\n"
            f"Provide a concise, accurate business answer based ONLY on these SQL results. "
            f"Format numbers clearly and use a bullet list or markdown table if multiple rows are returned."
        )
        ans_res = ai_client.models.generate_content(
            model="gemini-3.5-flash-lite",
            contents=answer_prompt,
            config=types.GenerateContentConfig(temperature=0.1),
        )
        tokens_used += getattr(ans_res.usage_metadata, "total_token_count", 0) or 0
        answer_text = ans_res.text or "Query returned no answer."

        citations = [{
            "source_num": 1,
            "file_name": doc_row["file_name"],
            "page_number": 1,
            "snippet": f"SQL Executed: {sql_query} | Rows returned: {len(result_dicts)}",
            "similarity": 1.0,
        }]
        return answer_text, citations, tokens_used
    finally:
        conn.close()


# --- Async Background Ingestion Task ---
def process_document_task(doc_id: str, user_id: str, filename: str, ext: str, file_bytes: bytes):
    try:
        if ext in TABULAR_EXTS:
            # 1. Save raw spreadsheet to private Supabase Storage
            storage_path = f"{user_id}/{doc_id}.{ext}"
            supabase.storage.from_(STORAGE_BUCKET).upload(
                path=storage_path,
                file=file_bytes,
                file_options={"content-type": "application/octet-stream", "upsert": "true"},
            )
            # 2. Build tiny schema summary (1 single vector chunk for discoverability!)
            conn, schema_summary = load_tabular_to_sqlite(file_bytes, ext, filename)
            conn.close()

            vec = embed_texts([schema_summary])[0]
            supabase.table("document_chunks").insert({
                "document_id": doc_id,
                "user_id": user_id,
                "content": schema_summary,
                "page_number": 1,
                "chunk_index": 0,
                "embedding": vec,
            }).execute()

            supabase.table("documents").update({
                "status": "ready",
                "chunk_count": 1,
                "storage_path": storage_path,
            }).eq("id", doc_id).execute()

        else:
          print(f"[Ingestion] doc_id={doc_id} extracting {ext}...", flush=True)
          pages = extract_unstructured_pages(file_bytes, ext)
          chunks = chunk_pages(pages)
          print(f"[Ingestion] doc_id={doc_id} created {len(chunks)} chunks", flush=True)

          total_inserted = 0
          batch_size = 8
          for i in range(0, len(chunks), batch_size):
              batch = chunks[i : i + batch_size]
              vectors = embed_texts([c["content"] for c in batch])
              rows_to_insert = [
                  {
                      "document_id": doc_id,
                      "user_id": user_id,
                      "content": chunk["content"],
                      "page_number": chunk["page_number"],
                      "chunk_index": chunk["chunk_index"],
                      "embedding": vec,
                  }
                  for chunk, vec in zip(batch, vectors)
              ]
              supabase.table("document_chunks").insert(rows_to_insert).execute()
              total_inserted += len(rows_to_insert)
              print(
                  f"[Ingestion] doc_id={doc_id} inserted {total_inserted}/{len(chunks)}",
                  flush=True,
              )

          supabase.table("documents").update({
              "status": "ready",
              "chunk_count": total_inserted,
          }).eq("id", doc_id).execute()
          print(f"[Ingestion] doc_id={doc_id} READY", flush=True)

    except Exception as e:
        print(f"[Ingestion Error] doc_id={doc_id}: {e}")
        supabase.table("documents").update({"status": "failed"}).eq("id", doc_id).execute()


# --- Routes ---
@app.get("/health")
def health_check():
    return {"status": "ok", "engine": "hybrid-fastembed-sqlite"}


@app.post("/upload", status_code=202)
async def upload_document(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    user_id: str = Depends(get_current_user_id),
):
    ext = file.filename.lower().split(".")[-1]
    if ext not in TABULAR_EXTS and ext not in UNSTRUCTURED_EXTS:
        raise HTTPException(
            status_code=400,
            detail="Unsupported file type. Use PDF, DOCX, TXT, XLSX, or CSV.",
        )

    file_bytes = await file.read()
    if len(file_bytes) > 15 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="File exceeds 15MB limit.")

    doc_mode = "tabular" if ext in TABULAR_EXTS else "rag"

    doc_record = supabase.table("documents").insert({
        "user_id": user_id,
        "file_name": file.filename,
        "file_type": ext,
        "file_size_bytes": len(file_bytes),
        "doc_mode": doc_mode,
        "status": "processing",
    }).execute().data[0]

    # Hand off parsing + embedding to background worker so HTTP returns immediately!
    background_tasks.add_task(
        process_document_task,
        doc_record["id"],
        user_id,
        file.filename,
        ext,
        file_bytes,
    )

    return {
        "document_id": doc_record["id"],
        "file_name": file.filename,
        "doc_mode": doc_mode,
        "status": "processing",
    }


@app.get("/documents")
def list_documents(user_id: str = Depends(get_current_user_id)):
    res = supabase.table("documents").select("*").eq("user_id", user_id).order("created_at", desc=True).execute()
    return res.data


@app.delete("/documents/{document_id}")
def delete_document(document_id: str, user_id: str = Depends(get_current_user_id)):
    doc = supabase.table("documents").select("storage_path").eq("id", document_id).eq("user_id", user_id).execute().data
    if doc and doc[0].get("storage_path"):
        try:
            supabase.storage.from_(STORAGE_BUCKET).remove([doc[0]["storage_path"]])
        except Exception:
            pass
    supabase.table("documents").delete().eq("id", document_id).eq("user_id", user_id).execute()
    return {"deleted": True}


class ChatRequest(BaseModel):
    query: str
    conversation_id: Optional[str] = None
    document_id: Optional[str] = None


# --- Conversations: List, History & Delete ---
@app.get("/conversations")
def list_conversations(user_id: str = Depends(get_current_user_id)):
    res = (
        supabase.table("conversations")
        .select("id, title, document_id, created_at")
        .eq("user_id", user_id)
        .order("created_at", desc=True)
        .limit(50)
        .execute()
    )
    return res.data or []


@app.get("/conversations/{conversation_id}/messages")
def get_conversation_messages(conversation_id: str, user_id: str = Depends(get_current_user_id)):
    conv = (
        supabase.table("conversations")
        .select("id")
        .eq("id", conversation_id)
        .eq("user_id", user_id)
        .execute()
        .data
    )
    if not conv:
        raise HTTPException(status_code=404, detail="Conversation not found")

    res = (
        supabase.table("messages")
        .select("id, role, content, citations, tokens_used, created_at")
        .eq("conversation_id", conversation_id)
        .eq("user_id", user_id)
        .order("created_at", desc=False)
        .execute()
    )
    return res.data or []


@app.delete("/conversations/{conversation_id}")
def delete_conversation(conversation_id: str, user_id: str = Depends(get_current_user_id)):
    # Verify ownership before removing child messages
    conv = (
        supabase.table("conversations")
        .select("id")
        .eq("id", conversation_id)
        .eq("user_id", user_id)
        .execute()
        .data
    )
    if not conv:
        raise HTTPException(status_code=404, detail="Conversation not found")

    # Delete child messages first (safe whether or not ON DELETE CASCADE is configured)
    supabase.table("messages").delete().eq("conversation_id", conversation_id).eq("user_id", user_id).execute()

    deleted = (
        supabase.table("conversations")
        .delete()
        .eq("id", conversation_id)
        .eq("user_id", user_id)
        .execute()
        .data
    )
    if not deleted:
        raise HTTPException(status_code=404, detail="Conversation could not be deleted")

    return {"deleted": True, "conversation_id": conversation_id}

def is_overview_query(query: str, matched_fname: Optional[str] = None) -> bool:
    text = query.lower()
    if matched_fname:
        text = text.replace(matched_fname.lower(), " ")
    words = re.findall(r"[a-z]+", text)
    if not words:
        return True
    overview_words = {
        "a", "an", "brief", "short", "quick",
        "what", "whats", "s", "is", "are", "was", "does", "do", "did", "can", "you",
        "tell", "me", "give", "show", "explain", "describe", "summarize", "summary",
        "overview", "about", "in", "inside", "of", "the", "this", "that", "these",
        "file", "doc", "document", "pdf", "docx", "txt", "it", "its", "have", "has",
        "contain", "contains", "content", "contents", "say", "says", "on", "there", "please",
    }
    return all(w in overview_words for w in words)


def is_all_docs_meta_query(query: str) -> bool:
    q = query.lower().strip()
    has_all_docs_phrase = bool(
        re.search(r"\b(?:all|every|each|my|uploaded)[\s_-]*(?:doc|document|file|pdf|spreadsheet)s?\b", q)
        or re.search(r"\b(?:alldocument|alldocuments|alldoc|alldocs|allfile|allfiles)\b", q)
        or re.search(r"\bhow\s+many\s+(?:doc|document|file|pdf|csv|sheet|upload)s?\b", q)
        or re.search(r"\blist\s+(?:of\s+)?(?:all\s+)?(?:my\s+)?(?:doc|document|file)s?\b", q)
        or re.search(r"\bcount\s+(?:of\s+|all\s+|total\s+)?(?:my\s+)?(?:doc|document|file)s?\b", q)
        or re.search(r"\bwhat\s+(?:doc|document|file)s?\b", q)
        or re.search(r"\bnumber\s+of\s+(?:doc|document|file)s?\b", q)
    )
    if not has_all_docs_phrase:
        return False

    cleaned = re.sub(
        r"\b(?:alldocument|alldocuments|alldoc|alldocs|allfile|allfiles)\b",
        " ",
        q,
    )
    words = re.findall(r"[a-z]+", cleaned)
    meta_words = {
        "a", "an", "the", "all", "every", "each", "both", "any", "my", "our", "your",
        "is", "are", "was", "were", "be", "been", "being", "am",
        "do", "does", "did", "can", "could", "would", "should", "will",
        "have", "has", "had", "there", "here", "this", "that", "these", "those",
        "what", "which", "who", "how", "many", "much", "number", "count", "total",
        "list", "show", "tell", "me", "give", "get", "display", "name", "names",
        "detail", "details", "info", "information", "summary", "summarize", "overview",
        "describe", "description", "explain", "brief", "short", "quick", "about",
        "of", "in", "on", "for", "with", "from", "to", "and", "or", "by", "please",
        "doc", "docs", "document", "documents", "file", "files", "pdf", "pdfs",
        "csv", "excel", "sheet", "sheets", "spreadsheet", "spreadsheets",
        "upload", "uploads", "uploaded", "present", "available", "existing", "stored",
        "saved", "indexed", "ready", "system", "workspace", "library", "database",
        "you", "i", "we", "contain", "contains", "content", "contents",
    }
    return all(w in meta_words for w in words)


@app.post("/chat")
def chat_with_documents(req: ChatRequest, user_id: str = Depends(get_current_user_id)):
    # Normalize empty strings from frontend to None
    doc_id = (req.document_id or "").strip() or None
    conv_id = (req.conversation_id or "").strip() or None

    # 1. Create or reuse conversation
    if conv_id:
        existing_conv = (
            supabase.table("conversations")
            .select("id")
            .eq("id", conv_id)
            .eq("user_id", user_id)
            .execute()
            .data
        )
        if not existing_conv:
            conv_id = None

    if not conv_id:
        conv = supabase.table("conversations").insert({
            "user_id": user_id,
            "title": req.query[:60],
            "document_id": doc_id,
        }).execute().data[0]
        conv_id = conv["id"]

    supabase.table("messages").insert({
        "conversation_id": conv_id,
        "user_id": user_id,
        "role": "user",
        "content": req.query,
    }).execute()

    # 2. Load the user's document catalog once (newest first, matching the sidebar)
    all_user_docs = (
        supabase.table("documents")
        .select("*")
        .eq("user_id", user_id)
        .order("created_at", desc=True)
        .execute()
        .data or []
    )

    # 3. Resolve target document for THIS turn (explicit selection OR filename mention)
    search_doc_id = doc_id
    target_doc = None
    matched_fname = None

    if doc_id:
        target_doc = next((d for d in all_user_docs if d["id"] == doc_id), None)
        if target_doc:
            matched_fname = target_doc.get("file_name")
    else:
        query_lower = req.query.lower()
        docs_by_len = sorted(
            all_user_docs,
            key=lambda d: len(d.get("file_name") or ""),
            reverse=True,
        )
        for udoc in docs_by_len:
            fname = (udoc.get("file_name") or "").strip().lower()
            if not fname:
                continue
            pattern = rf"(?<![a-z0-9_]){re.escape(fname)}(?![a-z0-9_])"
            if re.search(pattern, query_lower):
                target_doc = udoc
                matched_fname = udoc.get("file_name")
                search_doc_id = udoc["id"]
                break

    citations = []
    tokens_used = 0
    matches = []

    # 4a. All-Documents inventory / overview queries ("how many documents", "detail of all documents")
    if doc_id is None and target_doc is None and is_all_docs_meta_query(req.query):
        if not all_user_docs:
            answer_text = "You currently have 0 documents uploaded."
        else:
            ready_ids = [d["id"] for d in all_user_docs if d.get("status") == "ready"]
            intro_by_doc = {}
            if ready_ids:
                intro_rows = (
                    supabase.table("document_chunks")
                    .select("document_id, content, page_number, chunk_index")
                    .in_("document_id", ready_ids)
                    .eq("user_id", user_id)
                    .eq("chunk_index", 0)
                    .execute()
                    .data or []
                )
                for r in intro_rows:
                    intro_by_doc[r["document_id"]] = r

            context_blocks = []
            for idx, d in enumerate(all_user_docs, start=1):
                mode_label = "SQL (tabular)" if d.get("doc_mode") == "tabular" else "RAG (text)"
                intro = intro_by_doc.get(d["id"])
                excerpt = (intro["content"][:600] if intro else "No opening excerpt indexed yet.").strip()
                page_num = intro["page_number"] if intro else 1

                context_blocks.append(
                    f"[Source {idx}: {d['file_name']}] "
                    f"Type: {d.get('file_type', '').upper()} | Mode: {mode_label} | "
                    f"Status: {d.get('status')} | Chunks: {d.get('chunk_count', 0)}\n"
                    f"Opening Excerpt / Schema:\n{excerpt}"
                )
                citations.append({
                    "source_num": idx,
                    "file_name": d["file_name"],
                    "page_number": page_num,
                    "snippet": excerpt[:220] + ("..." if len(excerpt) > 220 else ""),
                    "similarity": 1.0,
                })

            catalog_text = "\n\n---\n\n".join(context_blocks)
            system_prompt = (
                f"You are a precise Document Intelligence AI assistant. "
                f"The user currently has exactly {len(all_user_docs)} uploaded document(s) listed below. "
                f"Answer using ALL {len(all_user_docs)} entries—do not omit any file. "
                f"Cite each file inline like [Source 1], [Source 2], etc. "
                f"Note briefly that file summaries are based on each document's opening excerpt or schema summary, "
                f"and that selecting a specific file enables deeper RAG answers or exact SQL analytics."
            )
            response = ai_client.models.generate_content(
                model="gemini-3.5-flash-lite",
                contents=f"Complete Document Catalog:\n{catalog_text}\n\nQuestion: {req.query}",
                config=types.GenerateContentConfig(system_instruction=system_prompt, temperature=0.2),
            )
            answer_text = response.text or "No response generated."
            tokens_used = getattr(response.usage_metadata, "total_token_count", 0) or 0

    # 4b. Target document is still processing or failed
    elif target_doc and target_doc.get("status") != "ready":
        answer_text = (
            f"`{target_doc['file_name']}` is currently `{target_doc.get('status')}` "
            f"and is not ready to search yet. Please wait for indexing to finish or re-upload the file."
        )

    # 4c. Explicit or filename-matched tabular file -> SQL analytics
    elif target_doc and target_doc.get("doc_mode") == "tabular":
        try:
            answer_text, citations, tokens_used = run_tabular_analytics(target_doc, req.query)
        except Exception as sql_err:
            answer_text = f"Could not run SQL analysis on {target_doc['file_name']}: {str(sql_err)}"

    # 4d. Scoped RAG overview OR general vector search
    else:
        target_rag_doc = target_doc if (target_doc and target_doc.get("doc_mode") != "tabular") else None
        target_tabular_doc = None

        if target_rag_doc and is_overview_query(req.query, matched_fname):
            direct_rows = (
                supabase.table("document_chunks")
                .select("content, page_number, chunk_index")
                .eq("document_id", target_rag_doc["id"])
                .eq("user_id", user_id)
                .order("chunk_index", desc=False)
                .limit(6)
                .execute()
                .data or []
            )
            matches = [
                {
                    "document_id": target_rag_doc["id"],
                    "file_name": target_rag_doc["file_name"],
                    "doc_mode": target_rag_doc.get("doc_mode", "rag"),
                    "content": row["content"],
                    "page_number": row["page_number"],
                    "similarity": 1.0,
                }
                for row in direct_rows
            ]
        else:
            query_vec = embed_texts([req.query])[0]
            threshold = 0.38 if search_doc_id is None else 0.32
            matches = supabase.rpc("match_document_chunks", {
                "query_embedding": query_vec,
                "match_threshold": threshold,
                "match_count": 15,
                "p_user_id": user_id,
                "p_document_id": search_doc_id,
            }).execute().data or []

            print(
                f"[Chat Search] scope={search_doc_id or 'ALL'} threshold={threshold} "
                f"hits={[(m['file_name'], round(m['similarity'], 3)) for m in matches]}",
                flush=True,
            )

            # Only auto-route to SQL in general mode when NO unstructured chunks matched
            if search_doc_id is None and matches:
                rag_matches = [m for m in matches if m.get("doc_mode") != "tabular"]
                tabular_matches = [m for m in matches if m.get("doc_mode") == "tabular"]
                if not rag_matches and tabular_matches:
                    target_tabular_doc = next(
                        (d for d in all_user_docs if d["id"] == tabular_matches[0]["document_id"]),
                        None,
                    )

        if target_tabular_doc:
            try:
                answer_text, citations, tokens_used = run_tabular_analytics(target_tabular_doc, req.query)
            except Exception as sql_err:
                answer_text = f"Could not run SQL analysis on {target_tabular_doc['file_name']}: {str(sql_err)}"
        else:
            context_blocks = []
            for idx, m in enumerate(matches[:8], start=1):
                is_tabular = m.get("doc_mode") == "tabular"
                label = "Schema Summary" if is_tabular else f"Page {m['page_number']}"
                context_blocks.append(f"[Source {idx}: {m['file_name']} ({label})]\n{m['content']}")
                citations.append({
                    "source_num": idx,
                    "file_name": m["file_name"],
                    "page_number": m["page_number"],
                    "snippet": m["content"][:220] + "...",
                    "similarity": round(m["similarity"], 3),
                })

            inventory_names = ", ".join(d["file_name"] for d in all_user_docs[:25]) or "None"
            context_text = (
                "\n\n---\n\n".join(context_blocks)
                if context_blocks
                else "No matching document excerpts found."
            )
            system_prompt = (
                "You are a precise Document Intelligence AI assistant. Answer the user's question ONLY using the provided "
                "document excerpts. Cite your sources inline like [Source 1] or [Source 2]. "
                f"For reference, the workspace currently has {len(all_user_docs)} uploaded file(s): {inventory_names}. "
                "Do not confuse the number of retrieved excerpts with the total number of uploaded documents. "
                "If a matched source is a spreadsheet Schema Summary and the user asks for exact calculations (totals, "
                "averages, counts, or filtering), note that selecting that spreadsheet file directly enables exact SQL analytics. "
                "If the answer is not in the excerpts, clearly state that the uploaded documents do not contain that information."
            )

            response = ai_client.models.generate_content(
                model="gemini-3.5-flash-lite",
                contents=f"Context:\n{context_text}\n\nQuestion: {req.query}",
                config=types.GenerateContentConfig(system_instruction=system_prompt, temperature=0.2),
            )
            answer_text = response.text or "No response generated."
            tokens_used = getattr(response.usage_metadata, "total_token_count", 0) or 0

    # 5. Save assistant reply
    supabase.table("messages").insert({
        "conversation_id": conv_id,
        "user_id": user_id,
        "role": "assistant",
        "content": answer_text,
        "citations": citations,
        "tokens_used": tokens_used,
    }).execute()

    return {
        "conversation_id": conv_id,
        "answer": answer_text,
        "citations": citations,
        "tokens_used": tokens_used,
        "active_scope": search_doc_id or "all",
    }


@app.delete("/conversations")
def delete_all_conversations(user_id: str = Depends(get_current_user_id)):
    supabase.table("messages").delete().eq("user_id", user_id).execute()
    supabase.table("conversations").delete().eq("user_id", user_id).execute()
    return {"deleted": True}


@app.post("/chat")
def chat_with_documents(req: ChatRequest, user_id: str = Depends(get_current_user_id)):
    # Normalize empty strings from frontend to None
    doc_id = (req.document_id or "").strip() or None
    conv_id = (req.conversation_id or "").strip() or None

    # 1. Create or reuse conversation
    if conv_id:
        existing_conv = (
            supabase.table("conversations")
            .select("id")
            .eq("id", conv_id)
            .eq("user_id", user_id)
            .execute()
            .data
        )
        if not existing_conv:
            conv_id = None

    if not conv_id:
        conv = supabase.table("conversations").insert({
            "user_id": user_id,
            "title": req.query[:60],
            "document_id": doc_id,
        }).execute().data[0]
        conv_id = conv["id"]

    supabase.table("messages").insert({
        "conversation_id": conv_id,
        "user_id": user_id,
        "role": "user",
        "content": req.query,
    }).execute()

    # 2. Check if explicitly scoped to a tabular (Excel/CSV) file
    target_tabular_doc = None
    if doc_id:
        doc_check = (
            supabase.table("documents")
            .select("*")
            .eq("id", doc_id)
            .eq("user_id", user_id)
            .execute()
            .data
        )
        if doc_check and doc_check[0].get("doc_mode") == "tabular":
            target_tabular_doc = doc_check[0]

    # 3. General mode (no file selected): check explicit filename mention first
    if not target_tabular_doc and doc_id is None:
        query_lower = req.query.lower()
        user_tabular_docs = (
            supabase.table("documents")
            .select("*")
            .eq("user_id", user_id)
            .eq("doc_mode", "tabular")
            .eq("status", "ready")
            .execute()
            .data or []
        )
        for tdoc in user_tabular_docs:
            fname = (tdoc.get("file_name") or "").lower()
            if fname and fname in query_lower:
                target_tabular_doc = tdoc
                break

    # 4. Run vector search across scoped doc (or ALL docs when doc_id is None)
    matches = []
    if not target_tabular_doc:
        query_vec = embed_texts([req.query])[0]
        matches = supabase.rpc("match_document_chunks", {
            "query_embedding": query_vec,
            "match_threshold": 0.40,
            "match_count": 8,
            "p_user_id": user_id,
            "p_document_id": doc_id,
        }).execute().data or []

        # Only auto-route to SQL in general mode when NO unstructured chunks matched
        if doc_id is None and matches:
            rag_matches = [m for m in matches if m.get("doc_mode") != "tabular"]
            tabular_matches = [m for m in matches if m.get("doc_mode") == "tabular"]
            if not rag_matches and tabular_matches:
                doc_check = (
                    supabase.table("documents")
                    .select("*")
                    .eq("id", tabular_matches[0]["document_id"])
                    .eq("user_id", user_id)
                    .execute()
                    .data
                )
                if doc_check:
                    target_tabular_doc = doc_check[0]

    # 5. Execute either Tabular SQL Analytics or Grounded RAG
    if target_tabular_doc:
        try:
            answer_text, citations, tokens_used = run_tabular_analytics(target_tabular_doc, req.query)
        except Exception as sql_err:
            answer_text = f"Could not run SQL analysis on {target_tabular_doc['file_name']}: {str(sql_err)}"
            citations = []
            tokens_used = 0
    else:
        citations = []
        context_blocks = []
        for idx, m in enumerate(matches[:6], start=1):
            is_tabular = m.get("doc_mode") == "tabular"
            label = "Schema Summary" if is_tabular else f"Page {m['page_number']}"
            context_blocks.append(f"[Source {idx}: {m['file_name']} ({label})]\n{m['content']}")
            citations.append({
                "source_num": idx,
                "file_name": m["file_name"],
                "page_number": m["page_number"],
                "snippet": m["content"][:220] + "...",
                "similarity": round(m["similarity"], 3),
            })

        context_text = "\n\n---\n\n".join(context_blocks) if context_blocks else "No matching document excerpts found."
        system_prompt = (
            "You are a precise Document Intelligence AI assistant. Answer the user's question ONLY using the provided "
            "document excerpts. Cite your sources inline like [Source 1] or [Source 2]. "
            "If a matched source is a spreadsheet Schema Summary and the user asks for exact calculations (totals, "
            "averages, counts, or filtering), note that selecting that spreadsheet file directly enables exact SQL analytics. "
            "If the answer is not in the excerpts, clearly state that the uploaded documents do not contain that information."
        )

        response = ai_client.models.generate_content(
            model="gemini-3.5-flash-lite",
            contents=f"Context:\n{context_text}\n\nQuestion: {req.query}",
            config=types.GenerateContentConfig(system_instruction=system_prompt, temperature=0.2),
        )
        answer_text = response.text or "No response generated."
        tokens_used = getattr(response.usage_metadata, "total_token_count", 0) or 0

    # 6. Save assistant reply
    supabase.table("messages").insert({
        "conversation_id": conv_id,
        "user_id": user_id,
        "role": "assistant",
        "content": answer_text,
        "citations": citations,
        "tokens_used": tokens_used,
    }).execute()

    return {
        "conversation_id": conv_id,
        "answer": answer_text,
        "citations": citations,
        "tokens_used": tokens_used,
        "active_scope": doc_id or "all",
    }

    # 33731