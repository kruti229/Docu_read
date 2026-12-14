"use client";

import React, { useState, useEffect, useRef } from "react";
import { supabase } from "@/lib/supabase";
import {
  FileText,
  Upload,
  Send,
  Trash2,
  MessageSquare,
  Plus,
  LogOut,
  BookOpen,
  Sparkles,
  ChevronDown,
  ChevronUp,
  Loader2,
  AlertCircle,
} from "lucide-react";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";

interface DocumentItem {
  id: string;
  file_name: string;
  file_type: string;
  status: string;
  chunk_count: number;
  created_at: string;
}

interface Citation {
  source_num: number;
  file_name: string;
  page_number: number;
  snippet: string;
  similarity: number;
}

interface Message {
  id?: string;
  role: "user" | "assistant";
  content: string;
  citations?: Citation[];
  tokens_used?: number;
}

interface Conversation {
  id: string;
  title: string;
  document_id: string | null;
  created_at: string;
}

export default function DocuMindDashboard() {
  // Auth state
  const [session, setSession] = useState<any>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [isSignUp, setIsSignUp] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState("");

  // App state
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [query, setQuery] = useState("");
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [expandedCitations, setExpandedCitations] = useState<Record<string, boolean>>({});
  const [totalTokens, setTotalTokens] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  interface DocumentItem {
  id: string;
  file_name: string;
  file_type: string;
  doc_mode?: "rag" | "tabular";
  status: string;
  chunk_count: number;
  created_at: string;
}

useEffect(() => {
    const hasProcessing = documents.some((d) => d.status === "processing");
    if (!session || !hasProcessing) return;
    const interval = setInterval(() => {
      fetchDocuments();
    }, 2500);
    return () => clearInterval(interval);
  }, [documents, session]);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthLoading(false);
    });
    const { data: listener } = supabase.auth.onAuthStateChange((_event, newSession) => {
      setSession(newSession);
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (session) {
      fetchDocuments();
      fetchConversations();
      fetchTokenUsage();
    }
  }, [session]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  const authHeaders = () => ({
    Authorization: `Bearer ${session?.access_token}`,
  });

  // --- Auth Handlers ---
  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError("");
    const { error } = isSignUp
      ? await supabase.auth.signUp({ email, password })
      : await supabase.auth.signInWithPassword({ email, password });

    if (error) setAuthError(error.message);
  };

  const handleLogout = async () => {
    await supabase.auth.signOut();
    setDocuments([]);
    setConversations([]);
    setMessages([]);
    setActiveConvId(null);
  };

  // --- Data Fetchers ---
  const fetchDocuments = async () => {
    try {
      const res = await fetch(`${API_URL}/documents`, { headers: authHeaders() });
      if (res.ok) setDocuments(await res.json());
    } catch {
      setErrorMsg("Could not connect to FastAPI backend on port 8000.");
    }
  };

  const fetchConversations = async () => {
    const { data } = await supabase
      .from("conversations")
      .select("*")
      .order("created_at", { ascending: false });
    if (data) setConversations(data);
  };

  const fetchTokenUsage = async () => {
    const { data } = await supabase.from("messages").select("tokens_used");
    if (data) {
      const sum = data.reduce((acc, row) => acc + (row.tokens_used || 0), 0);
      setTotalTokens(sum);
    }
  };

  const loadConversation = async (convId: string) => {
    setActiveConvId(convId);
    const { data } = await supabase
      .from("messages")
      .select("*")
      .eq("conversation_id", convId)
      .order("created_at", { ascending: true });
    if (data) setMessages(data as Message[]);
  };

  // --- Document Upload & Delete ---
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploading(true);
    setErrorMsg("");
    const formData = new FormData();
    formData.append("file", file);

    try {
      const res = await fetch(`${API_URL}/upload`, {
        method: "POST",
        headers: authHeaders(),
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Upload failed");
      await fetchDocuments();
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleDeleteDoc = async (docId: string) => {
    await fetch(`${API_URL}/documents/${docId}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    if (selectedDocId === docId) setSelectedDocId(null);
    await fetchDocuments();
  };

  // --- Chat Handler ---
  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim() || sending) return;

    const userText = query.trim();
    setQuery("");
    setErrorMsg("");
    setMessages((prev) => [...prev, { role: "user", content: userText }]);
    setSending(true);

    try {
      const res = await fetch(`${API_URL}/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders(),
        },
        body: JSON.stringify({
          query: userText,
          conversation_id: activeConvId,
          document_id: selectedDocId,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Chat request failed");

      if (!activeConvId && data.conversation_id) {
        setActiveConvId(data.conversation_id);
        fetchConversations();
      }

      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: data.answer,
          citations: data.citations,
          tokens_used: data.tokens_used,
        },
      ]);
      setTotalTokens((prev) => prev + (data.tokens_used || 0));
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setSending(false);
    }
  };

  const toggleCitation = (key: string) => {
    setExpandedCitations((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // --- Auth Screen ---
  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-white">
        <Loader2 className="w-8 h-8 animate-spin text-indigo-400" />
      </div>
    );
  }

  if (!session) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-100 p-4">
        <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-8 shadow-xl">
          <div className="flex items-center gap-2 text-indigo-400 font-semibold text-lg mb-2">
            <Sparkles className="w-5 h-5" />
            <span>DocuMind AI</span>
          </div>
          <h1 className="text-2xl font-bold mb-1">
            {isSignUp ? "Create your workspace" : "Welcome back"}
          </h1>
          <p className="text-sm text-slate-400 mb-6">
            Upload PDFs, DOCX, or TXT files and query your knowledge base with verifiable citations.
          </p>

          {authError && (
            <div className="mb-4 p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-300 text-sm">
              {authError}
            </div>
          )}

          <form onSubmit={handleAuth} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">Email</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 focus:border-indigo-500 focus:outline-none text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">Password</label>
              <input
                type="password"
                required
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 focus:border-indigo-500 focus:outline-none text-sm"
              />
            </div>
            <button
              type="submit"
              className="w-full py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 font-medium text-sm transition"
            >
              {isSignUp ? "Sign Up" : "Sign In"}
            </button>
          </form>

          <button
            onClick={() => setIsSignUp(!isSignUp)}
            className="w-full mt-4 text-xs text-slate-400 hover:text-slate-200"
          >
            {isSignUp ? "Already have an account? Sign in" : "Need an account? Sign up"}
          </button>
        </div>
      </div>
    );
  }

  // --- Main Workspace ---
  return (
    <div className="flex h-screen bg-slate-950 text-slate-100 overflow-hidden">
      {/* Sidebar */}
      <aside className="w-80 bg-slate-900 border-r border-slate-800 flex flex-col">
        {/* Brand Header */}
        <div className="p-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2 font-bold text-indigo-400">
            <Sparkles className="w-5 h-5" />
            <span>DocuMind SaaS</span>
          </div>
          <button
            onClick={() => {
              setActiveConvId(null);
              setMessages([]);
            }}
            title="New Chat"
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>

        {/* Upload Box */}
        <div className="p-4 border-b border-slate-800">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.docx,.txt,.xlsx,.xlsm,.csv"
            onChange={handleFileUpload}
            className="hidden"
          />
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="w-full py-2.5 px-3 rounded-xl border border-dashed border-indigo-500/50 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 text-sm font-medium flex items-center justify-center gap-2 transition disabled:opacity-50"
          >
            {uploading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Indexing Chunks...</span>
              </>
            ) : (
              <>
                <Upload className="w-4 h-4" />
                <span>Upload PDF / Excel / DOCX / CSV TXT</span>
              </>
            )}
          </button>
        </div>

        {/* Documents List */}
        <div className="p-4 border-b border-slate-800 flex-1 overflow-y-auto">
          <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
            <span>Knowledge Base ({documents.length})</span>
            {selectedDocId && (
              <button
                onClick={() => setSelectedDocId(null)}
                className="text-indigo-400 hover:underline normal-case font-normal"
              >
                Clear filter
              </button>
            )}
          </div>

          {documents.length === 0 ? (
            <p className="text-xs text-slate-500 italic">No documents uploaded yet.</p>
          ) : (
            <div className="space-y-1.5">
              {documents.map((doc) => {
                const isSelected = selectedDocId === doc.id;
                return (
                  <div
                    key={doc.id}
                    onClick={() => setSelectedDocId(isSelected ? null : doc.id)}
                    className={`group flex items-center justify-between p-2 rounded-lg text-xs cursor-pointer transition ${
                      isSelected
                        ? "bg-indigo-600/20 border border-indigo-500/40 text-indigo-200"
                        : "hover:bg-slate-800/70 text-slate-300"
                    }`}
                  >
                    <div className="flex items-center gap-2 truncate pr-2">
                      <FileText className="w-4 h-4 shrink-0 text-indigo-400" />
                      <div className="truncate">
                        <p className="truncate font-medium">{doc.file_name}</p>
                        <p className="text-[11px] text-slate-500 flex items-center gap-1.5">
                          <span className={`px-1.5 py-0.2 rounded text-[10px] font-semibold ${
                            doc.doc_mode === "tabular"
                              ? "bg-emerald-500/20 text-emerald-300"
                              : "bg-indigo-500/20 text-indigo-300"
                          }`}>
                            {doc.doc_mode === "tabular" ? "SQL" : "RAG"}
                          </span>
                          {doc.status === "processing" ? (
                            <span className="text-amber-400">Indexing...</span>
                          ) : (
                            <span>{doc.doc_mode === "tabular" ? "SQL Ready" : `${doc.chunk_count} chunks`} • {doc.status}</span>
                          )}
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteDoc(doc.id);
                      }}
                      className="opacity-0 group-hover:opacity-100 p-1 hover:text-red-400 transition"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Chat History */}
          <div className="mt-6">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
              Recent Chats
            </p>
            <div className="space-y-1">
              {conversations.map((conv) => (
                <button
                  key={conv.id}
                  onClick={() => loadConversation(conv.id)}
                  className={`w-full text-left flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs truncate transition ${
                    activeConvId === conv.id
                      ? "bg-slate-800 text-white"
                      : "text-slate-400 hover:bg-slate-800/50 hover:text-slate-200"
                  }`}
                >
                  <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{conv.title}</span>
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Usage & User Footer */}
        <div className="p-4 bg-slate-900/90 border-t border-slate-800 space-y-3">
          <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs flex justify-between">
            <span className="text-slate-400">Tokens Used</span>
            <span className="font-mono text-indigo-400">{totalTokens.toLocaleString()}</span>
          </div>
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="truncate max-w-[180px]">{session.user.email}</span>
            <button
              onClick={handleLogout}
              className="flex items-center gap-1 text-slate-400 hover:text-red-400"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Exit</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Main Chat Panel */}
      <main className="flex-1 flex flex-col">
        {/* Top Context Bar */}
        <header className="h-14 border-b border-slate-800 px-6 flex items-center justify-between bg-slate-900/40">
          <div className="flex items-center gap-2 text-sm">
            <BookOpen className="w-4 h-4 text-indigo-400" />
            <span className="text-slate-400">Scope:</span>
            <span className="font-medium text-slate-200">
              {selectedDocId
                ? documents.find((d) => d.id === selectedDocId)?.file_name || "Single Document"
                : `All Indexed Documents (${documents.length})`}
            </span>
          </div>
        </header>

        {/* Error Banner */}
        {errorMsg && (
          <div className="mx-6 mt-4 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* Messages Feed */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {messages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto">
              <div className="w-12 h-12 rounded-2xl bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400 mb-4">
                <Sparkles className="w-6 h-6" />
              </div>
              <h2 className="text-lg font-semibold mb-2">Ask your documents anything</h2>
              <p className="text-sm text-slate-400">
                Upload a PDF, DOCX, or TXT file on the left, then ask questions to get grounded answers with page-level source citations.
              </p>
            </div>
          ) : (
            messages.map((msg, idx) => (
              <div
                key={idx}
                className={`flex flex-col max-w-3xl ${
                  msg.role === "user" ? "ml-auto items-end" : "mr-auto items-start"
                }`}
              >
                <div
                  className={`px-4 py-3 rounded-2xl text-sm leading-relaxed whitespace-pre-wrap ${
                    msg.role === "user"
                      ? "bg-indigo-600 text-white"
                      : "bg-slate-900 border border-slate-800 text-slate-200"
                  }`}
                >
                  {msg.content}
                </div>

                {/* Source Citations */}
                {msg.citations && msg.citations.length > 0 && (
                  <div className="mt-2 w-full space-y-1.5">
                    <p className="text-[11px] font-medium text-slate-400">
                      Sources ({msg.citations.length}):
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {msg.citations.map((cit, cIdx) => {
                        const key = `${idx}-${cIdx}`;
                        const isOpen = !!expandedCitations[key];
                        return (
                          <div key={key} className="w-full sm:w-auto">
                            <button
                              onClick={() => toggleCitation(key)}
                              className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-xs text-indigo-300 transition"
                            >
                              <FileText className="w-3 h-3" />
                              <span>
                                [{cit.source_num}] {cit.file_name} • p.{cit.page_number}
                              </span>
                              <span className="text-slate-500">
                                ({Math.round(cit.similarity * 100)}%)
                              </span>
                              {isOpen ? (
                                <ChevronUp className="w-3 h-3" />
                              ) : (
                                <ChevronDown className="w-3 h-3" />
                              )}
                            </button>
                            {isOpen && (
                              <div className="mt-1.5 p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 text-xs text-slate-400 max-w-xl">
                                "{cit.snippet}"
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            ))
          )}

          {sending && (
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
              <span>Searching vector chunks & generating grounded answer...</span>
            </div>
          )}
          <div ref={chatEndRef} />
        </div>

        {/* Input Form */}
        <form onSubmit={handleSendMessage} className="p-4 border-t border-slate-800 bg-slate-900/40">
          <div className="max-w-3xl mx-auto flex gap-2">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Ask a question about your uploaded documents..."
              className="flex-1 px-4 py-3 rounded-xl bg-slate-900 border border-slate-800 focus:border-indigo-500 focus:outline-none text-sm"
            />
            <button
              type="submit"
              disabled={sending || !query.trim()}
              className="px-5 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-medium text-sm flex items-center gap-2 transition"
            >
              <Send className="w-4 h-4" />
              <span>Ask</span>
            </button>
          </div>
        </form>
      </main>
    </div>
  );
}