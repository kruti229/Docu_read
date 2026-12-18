"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import { createClient, Session } from "@supabase/supabase-js";
import {
  Upload,
  FileText,
  FileSpreadsheet,
  Trash2,
  Send,
  Loader2,
  LogOut,
  MessageSquare,
  Plus,
  X,
  ChevronDown,
  ChevronUp,
  Database,
  Search,
  Sparkles,
  AlertCircle,
} from "lucide-react";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
);

const API_URL = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000").replace(
  /\/+$/,
  ""
);

interface DocumentItem {
  id: string;
  file_name: string;
  file_type: string;
  doc_mode?: "rag" | "tabular";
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

interface ChatMessage {
  id?: string;
  role: "user" | "assistant";
  content: string;
  citations?: Citation[] | null;
  tokens_used?: number;
  created_at?: string;
}

interface ConversationItem {
  id: string;
  title: string;
  document_id: string | null;
  created_at: string;
}

export default function DocuMindPage() {
  // Auth state
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authMode, setAuthMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState("");
  const [authMessage, setAuthMessage] = useState("");

  // Workspace state
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [loadingChat, setLoadingChat] = useState(false);
  const [errorBanner, setErrorBanner] = useState("");
  const [expandedCitations, setExpandedCitations] = useState<Record<string, boolean>>({});

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const accessToken = session?.access_token;

  // --- Auth Session Lifecycle ---
  useEffect(() => {
    let active = true;
    supabase.auth.getSession().then(({ data }) => {
      if (!active) return;
      setSession(data.session ?? null);
      setAuthReady(true);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      if (!nextSession) {
        setDocuments([]);
        setConversations([]);
        setSelectedDocId(null);
        setConversationId(null);
        setMessages([]);
        setExpandedCitations({});
      }
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  // --- Data Fetching Helpers ---
  const fetchDocuments = useCallback(async () => {
    if (!accessToken) return;
    try {
      const res = await fetch(`${API_URL}/documents`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.ok) {
        const data: DocumentItem[] = await res.json();
        setDocuments(data);
      }
    } catch {
      // Keep existing list on transient network failure
    }
  }, [accessToken]);

  const fetchConversations = useCallback(async () => {
    if (!accessToken) return;
    try {
      const res = await fetch(`${API_URL}/conversations`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.ok) {
        const data: ConversationItem[] = await res.json();
        setConversations(data);
      }
    } catch {
      // Keep existing list on transient network failure
    }
  }, [accessToken]);

  // Initial load on sign-in
  useEffect(() => {
    if (!accessToken) return;
    fetchDocuments();
    fetchConversations();
  }, [accessToken, fetchDocuments, fetchConversations]);

  // Live polling while any document is indexing
  useEffect(() => {
    const hasProcessing = documents.some((d) => d.status === "processing");
    if (!accessToken || !hasProcessing) return;
    const interval = setInterval(() => {
      fetchDocuments();
    }, 2500);
    return () => clearInterval(interval);
  }, [documents, accessToken, fetchDocuments]);

  // Auto-scroll chat to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  // --- Auth Actions ---
  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError("");
    setAuthMessage("");
    setAuthLoading(true);
    try {
      if (authMode === "signin") {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) setAuthError(error.message);
      } else {
        const { error } = await supabase.auth.signUp({ email, password });
        if (error) {
          setAuthError(error.message);
        } else {
          setAuthMessage("Account created. Check your email if confirmation is enabled.");
        }
      }
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSignOut = async () => {
    await supabase.auth.signOut();
  };

  // --- Scope & Conversation Helpers ---
  const handleSelectDocument = (docId: string | null) => {
    setSelectedDocId(docId);
    setConversationId(null);
    setMessages([]);
    setExpandedCitations({});
    setErrorBanner("");
  };

  const handleNewChat = () => {
    setConversationId(null);
    setMessages([]);
    setExpandedCitations({});
    setErrorBanner("");
  };

  const handleOpenConversation = async (conv: ConversationItem) => {
    if (!accessToken) return;
    setErrorBanner("");
    setLoadingChat(true);
    setConversationId(conv.id);
    setExpandedCitations({});

    // Keep scope chip synced only if the referenced document still exists
    const docStillExists =
      conv.document_id && documents.some((d) => d.id === conv.document_id);
    setSelectedDocId(docStillExists ? conv.document_id : null);

    try {
      const res = await fetch(`${API_URL}/conversations/${conv.id}/messages`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setErrorBanner(err.detail || "Failed to load conversation messages.");
        return;
      }
      const data: ChatMessage[] = await res.json();
      setMessages(data);
    } catch {
      setErrorBanner("Network error while loading conversation.");
    } finally {
      setLoadingChat(false);
    }
  };

  const handleDeleteConversation = async (convId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!accessToken) return;
    setErrorBanner("");
    try {
      const res = await fetch(`${API_URL}/conversations/${convId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setErrorBanner(err.detail || "Failed to delete chat.");
        return;
      }
      setConversations((prev) => prev.filter((c) => c.id !== convId));
      if (conversationId === convId) {
        setConversationId(null);
        setMessages([]);
        setExpandedCitations({});
      }
    } catch {
      setErrorBanner("Network error while deleting chat.");
    }
  };

  const handleClearAllConversations = async () => {
    if (!accessToken || conversations.length === 0) return;
    if (!window.confirm("Delete all chat history?")) return;
    setErrorBanner("");
    try {
      const res = await fetch(`${API_URL}/conversations`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setErrorBanner(err.detail || "Failed to clear chat history.");
        return;
      }
      setConversations([]);
      setConversationId(null);
      setMessages([]);
      setExpandedCitations({});
    } catch {
      setErrorBanner("Network error while clearing chat history.");
    }
  };

  // --- Document Actions ---
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !accessToken) return;
    e.target.value = "";

    setErrorBanner("");
    if (file.size > 15 * 1024 * 1024) {
      setErrorBanner("File exceeds the 15 MB demo upload limit.");
      return;
    }

    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);

      const res = await fetch(`${API_URL}/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: formData,
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setErrorBanner(err.detail || "Upload failed.");
        return;
      }

      await fetchDocuments();
    } catch {
      setErrorBanner("Network error during upload. Check if the backend is awake.");
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteDocument = async (docId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!accessToken) return;
    setErrorBanner("");
    try {
      const res = await fetch(`${API_URL}/documents/${docId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setErrorBanner(err.detail || "Failed to delete document.");
        return;
      }
      setDocuments((prev) => prev.filter((d) => d.id !== docId));
      if (selectedDocId === docId) {
        handleSelectDocument(null);
      }
    } catch {
      setErrorBanner("Network error while deleting document.");
    }
  };

  // --- Chat Action ---
  const handleSendMessage = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const userText = input.trim();
    if (!userText || !accessToken || sending) return;

    setErrorBanner("");
    setInput("");
    setSending(true);
    setMessages((prev) => [...prev, { role: "user", content: userText }]);

    try {
      const res = await fetch(`${API_URL}/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          query: userText,
          conversation_id: conversationId || null,
          document_id: selectedDocId || null,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setErrorBanner(err.detail || "Failed to generate response.");
        setMessages((prev) => prev.slice(0, -1));
        setInput(userText);
        return;
      }

      const data = await res.json();
      setConversationId(data.conversation_id);
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: data.answer || "No response generated.",
          citations: data.citations || [],
          tokens_used: data.tokens_used || 0,
        },
      ]);
      fetchConversations();
    } catch {
      setErrorBanner("Network error while contacting backend.");
      setMessages((prev) => prev.slice(0, -1));
      setInput(userText);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  const toggleCitation = (key: string) => {
    setExpandedCitations((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const selectedDoc = documents.find((d) => d.id === selectedDocId) || null;

  // --- Initial Loading Screen ---
  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-200 flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-indigo-400" />
      </div>
    );
  }

  // --- Auth Screen ---
  if (!session) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4">
        <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/90 p-8 shadow-2xl">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/20 border border-indigo-500/30 flex items-center justify-center">
              <Sparkles className="w-5 h-5 text-indigo-400" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight">DocuMind AI</h1>
              <p className="text-xs text-slate-400">
                Hybrid RAG &amp; SQL Document Intelligence
              </p>
            </div>
          </div>

          <div className="flex rounded-lg bg-slate-950 p-1 mb-6 border border-slate-800">
            <button
              type="button"
              onClick={() => {
                setAuthMode("signin");
                setAuthError("");
                setAuthMessage("");
              }}
              className={`flex-1 py-2 text-sm font-medium rounded-md transition ${
                authMode === "signin"
                  ? "bg-indigo-600 text-white"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthMode("signup");
                setAuthError("");
                setAuthMessage("");
              }}
              className={`flex-1 py-2 text-sm font-medium rounded-md transition ${
                authMode === "signup"
                  ? "bg-indigo-600 text-white"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Sign Up
            </button>
          </div>

          <form onSubmit={handleAuthSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1.5">
                Email
              </label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1.5">
                Password
              </label>
              <input
                type="password"
                required
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            {authError && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                {authError}
              </div>
            )}

            {authMessage && (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                {authMessage}
              </div>
            )}

            <button
              type="submit"
              disabled={authLoading}
              className="w-full py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium transition flex items-center justify-center gap-2 disabled:opacity-50"
            >
              {authLoading && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>{authMode === "signin" ? "Sign In" : "Create Account"}</span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  // --- Main Workspace ---
  return (
    <div className="h-screen bg-slate-950 text-slate-100 flex overflow-hidden">
      {/* Sidebar */}
      <aside className="w-72 md:w-80 shrink-0 border-r border-slate-800 bg-slate-900/60 flex flex-col p-4">
        {/* Brand */}
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 border border-indigo-500/30 flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4 text-indigo-400" />
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-bold tracking-tight truncate">DocuMind AI</h1>
              <p className="text-[11px] text-slate-400 truncate">
                {session.user.email}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleSignOut}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
            title="Sign Out"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>

        {/* Upload Button */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,.docx,.txt,.xlsx,.xlsm,.csv"
          onChange={handleFileUpload}
          className="hidden"
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
          className="w-full py-2.5 px-3 rounded-xl border border-dashed border-indigo-500/50 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 text-xs font-medium flex items-center justify-center gap-2 transition disabled:opacity-50"
        >
          {uploading ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Uploading...</span>
            </>
          ) : (
            <>
              <Upload className="w-4 h-4" />
              <span>Upload PDF / Excel / DOCX / CSV</span>
            </>
          )}
        </button>
        <p className="text-[10px] text-slate-500 mt-1.5 text-center">
          Demo cap: 15 MB (best under ~10–15 PDF pages or ~5 MB sheets)
        </p>

        {/* Scrollable Documents + Chats Area */}
        <div className="flex-1 overflow-y-auto mt-5 pr-1 flex flex-col">
          {/* Documents Section */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Documents ({documents.length})
              </span>
              {selectedDocId && (
                <button
                  type="button"
                  onClick={() => handleSelectDocument(null)}
                  className="text-[11px] text-indigo-400 hover:text-indigo-300"
                >
                  All Docs
                </button>
              )}
            </div>

            <div className="space-y-1.5">
              {documents.length === 0 ? (
                <p className="text-xs text-slate-500 py-2">
                  No documents uploaded yet.
                </p>
              ) : (
                documents.map((doc) => {
                  const isSelected = selectedDocId === doc.id;
                  const isReady = doc.status === "ready";
                  const isTabular = doc.doc_mode === "tabular";

                  return (
                    <div
                      key={doc.id}
                      onClick={() => {
                        if (!isReady) return;
                        handleSelectDocument(isSelected ? null : doc.id);
                      }}
                      className={`group flex items-start justify-between gap-2 p-2.5 rounded-xl border transition ${
                        !isReady
                          ? "border-slate-800/80 bg-slate-900/40 cursor-default"
                          : isSelected
                          ? "border-indigo-500/60 bg-indigo-500/15 cursor-pointer"
                          : "border-slate-800 bg-slate-900/70 hover:border-slate-700 cursor-pointer"
                      }`}
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        {isTabular ? (
                          <FileSpreadsheet className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                        ) : (
                          <FileText className="w-4 h-4 text-indigo-400 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-slate-200 truncate">
                            {doc.file_name}
                          </p>
                          <p className="text-[11px] text-slate-500 flex items-center gap-1.5 mt-0.5">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[9px] font-semibold ${
                                isTabular
                                  ? "bg-emerald-500/20 text-emerald-300"
                                  : "bg-indigo-500/20 text-indigo-300"
                              }`}
                            >
                              {isTabular ? "SQL" : "RAG"}
                            </span>
                            {doc.status === "processing" ? (
                              <span className="text-amber-400 inline-flex items-center gap-1">
                                <Loader2 className="w-3 h-3 animate-spin" />
                                Indexing...
                              </span>
                            ) : doc.status === "failed" ? (
                              <span className="text-red-400 inline-flex items-center gap-1">
                                <AlertCircle className="w-3 h-3" />
                                failed
                              </span>
                            ) : (
                              <span>
                                {isTabular
                                  ? "SQL Ready"
                                  : `${doc.chunk_count} chunks`}{" "}
                                • ready
                              </span>
                            )}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => handleDeleteDocument(doc.id, e)}
                        className="opacity-70 hover:opacity-100 text-slate-500 hover:text-red-400 shrink-0 p-1 transition"
                        title="Delete document"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Conversations History Section */}
          <div className="mt-6 pt-4 border-t border-slate-800">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Chats
              </span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleNewChat}
                  className="text-[11px] text-indigo-400 hover:text-indigo-300 flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>New</span>
                </button>
                {conversations.length > 0 && (
                  <button
                    type="button"
                    onClick={handleClearAllConversations}
                    className="text-[11px] text-slate-500 hover:text-red-400 transition"
                    title="Delete all chats"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-1">
              {conversations.length === 0 ? (
                <p className="text-xs text-slate-500 py-1">No saved chats yet.</p>
              ) : (
                conversations.map((conv) => (
                  <div
                    key={conv.id}
                    onClick={() => handleOpenConversation(conv)}
                    className={`group flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs cursor-pointer transition ${
                      conversationId === conv.id
                        ? "bg-slate-800 text-white"
                        : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">
                        {conv.title || "Untitled chat"}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => handleDeleteConversation(conv.id, e)}
                      className="opacity-70 hover:opacity-100 text-slate-500 hover:text-red-400 shrink-0 p-0.5 transition"
                      title="Delete chat"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </aside>

      {/* Main Chat Area */}
      <main className="flex-1 flex flex-col min-w-0">
        {/* Top Bar with Active Scope */}
        <header className="h-14 shrink-0 border-b border-slate-800 bg-slate-900/40 px-5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0 text-xs">
            {selectedDoc ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-indigo-500/20 text-indigo-200 border border-indigo-500/30 max-w-full">
                {selectedDoc.doc_mode === "tabular" ? (
                  <Database className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-indigo-300 shrink-0" />
                )}
                <span className="truncate">
                  Scoped to: {selectedDoc.file_name}
                </span>
                <button
                  type="button"
                  onClick={() => handleSelectDocument(null)}
                  className="hover:text-white shrink-0 ml-1"
                  title="Clear filter and search all documents"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-800 text-slate-300 border border-slate-700">
                <Search className="w-3.5 h-3.5 text-slate-400" />
                <span>Searching: All Documents</span>
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={handleNewChat}
            className="text-xs px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-800/80 hover:bg-slate-700 text-slate-200 flex items-center gap-1.5 shrink-0 transition"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Chat</span>
          </button>
        </header>

        {/* Error Banner */}
        {errorBanner && (
          <div className="mx-5 mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs text-red-300 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span className="truncate">{errorBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorBanner("")}
              className="text-red-300 hover:text-white shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Messages Area */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {loadingChat ? (
            <div className="h-full flex items-center justify-center text-slate-400 gap-2 text-sm">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Loading conversation...</span>
            </div>
          ) : messages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto px-4">
              <div className="w-12 h-12 rounded-2xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center mb-4">
                <Sparkles className="w-6 h-6 text-indigo-400" />
              </div>
              <h2 className="text-lg font-semibold text-slate-100">
                {selectedDoc
                  ? `Ask anything about ${selectedDoc.file_name}`
                  : "Ask across all uploaded documents"}
              </h2>
              <p className="text-xs text-slate-400 mt-2 leading-relaxed">
                {selectedDoc?.doc_mode === "tabular"
                  ? "This spreadsheet is routed through an in-memory SQLite engine for exact sums, averages, grouping, and filters."
                  : "Select a PDF/DOCX/TXT for focused RAG citations, select an Excel/CSV for exact SQL analytics, or leave the filter clear to search across all documents."}
              </p>
            </div>
          ) : (
            messages.map((msg, msgIdx) => (
              <div
                key={msg.id || msgIdx}
                className={`flex ${
                  msg.role === "user" ? "justify-end" : "justify-start"
                }`}
              >
                <div
                  className={`max-w-3xl rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                    msg.role === "user"
                      ? "bg-indigo-600 text-white"
                      : "bg-slate-900 border border-slate-800 text-slate-200"
                  }`}
                >
                  <div className="whitespace-pre-wrap break-words">
                    {msg.content}
                  </div>

                  {/* Source Citations */}
                  {msg.role === "assistant" &&
                    msg.citations &&
                    msg.citations.length > 0 && (
                      <div className="mt-3 pt-3 border-t border-slate-800 space-y-2">
                        <div className="flex flex-wrap gap-1.5">
                          {msg.citations.map((cit) => {
                            const key = `${msgIdx}-${cit.source_num}`;
                            const isOpen = !!expandedCitations[key];
                            const isSql = cit.snippet?.startsWith("SQL Executed:");
                            return (
                              <button
                                key={key}
                                type="button"
                                onClick={() => toggleCitation(key)}
                                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium border transition ${
                                  isSql
                                    ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20"
                                    : "bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700"
                                }`}
                              >
                                <span>
                                  [{cit.source_num}] {cit.file_name}
                                  {isSql ? " • SQL" : ` • p.${cit.page_number}`}
                                </span>
                                {isOpen ? (
                                  <ChevronUp className="w-3 h-3" />
                                ) : (
                                  <ChevronDown className="w-3 h-3" />
                                )}
                              </button>
                            );
                          })}
                        </div>

                        {msg.citations.map((cit) => {
                          const key = `${msgIdx}-${cit.source_num}`;
                          if (!expandedCitations[key]) return null;
                          return (
                            <div
                              key={`${key}-detail`}
                              className="rounded-lg bg-slate-950 border border-slate-800 p-2.5 text-[11px] text-slate-400 font-mono whitespace-pre-wrap break-words"
                            >
                              <div className="text-slate-300 mb-1 font-sans font-medium">
                                Source {cit.source_num}: {cit.file_name} (match{" "}
                                {Math.round(cit.similarity * 100)}%)
                              </div>
                              {cit.snippet}
                            </div>
                          );
                        })}
                      </div>
                    )}
                </div>
              </div>
            ))
          )}

          {sending && (
            <div className="flex justify-start">
              <div className="rounded-2xl bg-slate-900 border border-slate-800 px-4 py-3 text-sm text-slate-400 flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
                <span>
                  {selectedDoc?.doc_mode === "tabular"
                    ? "Running SQL analytics..."
                    : "Searching documents and generating answer..."}
                </span>
              </div>
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>

        {/* Input Composer */}
        <form
          onSubmit={handleSendMessage}
          className="border-t border-slate-800 bg-slate-900/40 p-4"
        >
          <div className="max-w-4xl mx-auto flex items-end gap-2.5">
            <textarea
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                selectedDoc
                  ? `Ask about ${selectedDoc.file_name}...`
                  : "Ask across all uploaded documents (or mention a CSV/Excel filename)..."
              }
              className="flex-1 resize-none rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none max-h-36"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              className="h-11 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium flex items-center justify-center gap-1.5 transition disabled:opacity-50 shrink-0"
            >
              {sending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Send className="w-4 h-4" />
              )}
            </button>
          </div>
        </form>
      </main>
    </div>
  );
}