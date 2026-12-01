import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Input } from "@termix-ssh/plugin-sdk/ui";
import {
  ArrowLeft,
  Copy,
  FileCode2,
  Folder,
  FolderGit2,
  GitBranch,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type {
  HerdrFilesResponse,
  HerdrGitChange,
  HerdrGitChangesResponse,
} from "../shared/herdr";
import { apiErrorMessage, type HerdrApi } from "./api";

export interface WorkspaceInspectorProps {
  api: HerdrApi;
  cwd: string | null;
  machine?: string | null;
  onClose: () => void;
}

type InspectorTab = "changes" | "files";

function statusBadge(change: HerdrGitChange): { label: string; cls: string } {
  const code =
    change.indexStatus === "?" && change.workTreeStatus === "?"
      ? "?"
      : change.workTreeStatus !== " "
        ? change.workTreeStatus
        : change.indexStatus;
  if (code === "?") return { label: "U", cls: "text-emerald-400" };
  if (code === "A") return { label: "A", cls: "text-emerald-400" };
  if (code === "D") return { label: "D", cls: "text-red-400" };
  if (code === "R") return { label: "R", cls: "text-sky-400" };
  return { label: code || "M", cls: "text-amber-400" };
}

function parentPath(p: string): string {
  const cleaned = p.replace(/\/+$/, "");
  const idx = cleaned.lastIndexOf("/");
  if (idx <= 0) return "/";
  return cleaned.slice(0, idx);
}

export function WorkspaceInspector({
  api,
  cwd,
  machine,
  onClose,
}: WorkspaceInspectorProps): React.ReactElement {
  const { t } = useTranslation();
  const [tab, setTab] = useState<InspectorTab>("changes");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Git changes state
  const [gitData, setGitData] = useState<HerdrGitChangesResponse | null>(null);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);

  // File browser state
  const [browseCwd, setBrowseCwd] = useState<string>(cwd ?? "");
  const [filesData, setFilesData] = useState<HerdrFilesResponse | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileFilter, setFileFilter] = useState("");

  useEffect(() => {
    if (cwd) {
      setBrowseCwd(cwd);
      setSelectedDiffPath(null);
      setSelectedFile(null);
    }
  }, [cwd, machine]);

  const loadChanges = useCallback(
    async (diffPath?: string | null) => {
      if (!cwd) return;
      setLoading(true);
      setError(null);
      try {
        const res = await api.changes(cwd, machine, diffPath ?? null);
        setGitData(res);
      } catch (err) {
        setError(apiErrorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [api, cwd, machine],
  );

  const loadFiles = useCallback(
    async (dir: string, filePath?: string | null) => {
      if (!dir) return;
      setLoading(true);
      setError(null);
      try {
        const res = await api.files(dir, machine, filePath ?? null);
        setFilesData(res);
      } catch (err) {
        setError(apiErrorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [api, machine],
  );

  useEffect(() => {
    if (!cwd) return;
    if (tab === "changes") {
      void loadChanges(selectedDiffPath);
    } else {
      void loadFiles(browseCwd || cwd, selectedFile);
    }
  }, [
    tab,
    cwd,
    browseCwd,
    selectedDiffPath,
    selectedFile,
    loadChanges,
    loadFiles,
  ]);

  const filteredEntries = useMemo(() => {
    const entries = filesData?.entries ?? [];
    const q = fileFilter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [filesData, fileFilter]);

  const copyPath = async (p: string) => {
    try {
      await navigator.clipboard.writeText(p);
      toast.success(t("inspector.copiedPath"));
    } catch {
      // Clipboard may be unavailable in non-HTTPS contexts.
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-card text-foreground">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-1.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setTab("changes")}
            className={`flex items-center gap-1 px-2 py-1 text-xs font-medium transition-colors ${
              tab === "changes"
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <FolderGit2 className="h-3.5 w-3.5" />
            <span>{t("inspector.changesTab")}</span>
            {gitData && gitData.changes.length > 0 && (
              <span className="ml-0.5 text-[10px] text-primary">
                {gitData.changes.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setTab("files")}
            className={`flex items-center gap-1 px-2 py-1 text-xs font-medium transition-colors ${
              tab === "files"
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Folder className="h-3.5 w-3.5" />
            <span>{t("inspector.filesTab")}</span>
          </button>
        </div>

        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() =>
              tab === "changes"
                ? void loadChanges(selectedDiffPath)
                : void loadFiles(browseCwd || cwd || "", selectedFile)
            }
            disabled={loading || !cwd}
            title={t("inspector.refresh")}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
            />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            title={t("inspector.close")}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {!cwd ? (
        <div className="p-4 text-xs text-muted-foreground">
          {t("inspector.noCwd")}
        </div>
      ) : error ? (
        <div className="p-3 text-xs text-destructive">{error}</div>
      ) : tab === "changes" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {gitData && !gitData.isGitRepo ? (
            <div className="p-4 text-xs text-muted-foreground">
              {t("inspector.notGitRepo")}
            </div>
          ) : (
            <>
              {gitData?.branch && (
                <div className="flex items-center justify-between border-b border-border/60 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                  <span className="flex items-center gap-1 truncate font-mono text-foreground">
                    <GitBranch className="h-3 w-3 shrink-0 text-primary" />
                    {gitData.branch}
                  </span>
                  {(gitData.ahead || gitData.behind) && (
                    <span className="shrink-0 font-mono">
                      {gitData.ahead ? `↑${gitData.ahead}` : ""}{" "}
                      {gitData.behind ? `↓${gitData.behind}` : ""}
                    </span>
                  )}
                </div>
              )}

              {selectedDiffPath ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="flex items-center gap-1.5 border-b border-border/60 px-2.5 py-1.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setSelectedDiffPath(null)}
                      className="text-muted-foreground hover:text-foreground"
                      title={t("inspector.back")}
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                    </button>
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                      {selectedDiffPath}
                    </span>
                  </div>
                  <pre className="min-h-0 flex-1 overflow-auto p-2 font-mono text-[11px] leading-relaxed">
                    {(gitData?.diff || t("inspector.emptyDiff"))
                      .split("\n")
                      .map((line, i) => {
                        const cls =
                          line.startsWith("+") && !line.startsWith("+++")
                            ? "text-emerald-400"
                            : line.startsWith("-") && !line.startsWith("---")
                              ? "text-red-400"
                              : line.startsWith("@@")
                                ? "text-sky-400"
                                : "text-foreground/85";
                        return (
                          <div key={i} className={cls}>
                            {line || " "}
                          </div>
                        );
                      })}
                  </pre>
                </div>
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border/50">
                  {gitData && gitData.changes.length === 0 ? (
                    <div className="p-4 text-xs text-muted-foreground">
                      {t("inspector.cleanTree")}
                    </div>
                  ) : (
                    (gitData?.changes ?? []).map((ch) => {
                      const badge = statusBadge(ch);
                      return (
                        <button
                          key={ch.path}
                          type="button"
                          onClick={() => setSelectedDiffPath(ch.path)}
                          className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent/50"
                        >
                          <span
                            className={`w-4 shrink-0 font-mono text-[11px] font-semibold ${badge.cls}`}
                          >
                            {badge.label}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                            {ch.path}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex items-center gap-1.5 border-b border-border/60 px-2.5 py-1.5 text-[11px]">
            {selectedFile ? (
              <button
                type="button"
                onClick={() => setSelectedFile(null)}
                className="text-muted-foreground hover:text-foreground"
                title={t("inspector.back")}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setBrowseCwd((p) => parentPath(p))}
                className="text-muted-foreground hover:text-foreground"
                title={t("inspector.parentDir")}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
              </button>
            )}
            <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
              {selectedFile || browseCwd}
            </span>
            <button
              type="button"
              onClick={() => void copyPath(selectedFile || browseCwd)}
              className="text-muted-foreground hover:text-foreground"
              title={t("inspector.copyPath")}
            >
              <Copy className="h-3 w-3" />
            </button>
          </div>

          {selectedFile ? (
            <pre className="min-h-0 flex-1 overflow-auto p-2 font-mono text-[11px] leading-relaxed text-foreground/90">
              {filesData?.file?.content ?? ""}
            </pre>
          ) : (
            <>
              <div className="border-b border-border/60 px-2.5 py-1.5">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={fileFilter}
                    onChange={(e) => setFileFilter(e.target.value)}
                    placeholder={t("inspector.filterFiles")}
                    className="h-7 pl-6 text-xs"
                  />
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border/40">
                {filteredEntries.length === 0 ? (
                  <div className="p-4 text-xs text-muted-foreground">
                    {t("inspector.noFiles")}
                  </div>
                ) : (
                  filteredEntries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => {
                        if (entry.kind === "dir") {
                          setBrowseCwd(entry.path);
                          setFileFilter("");
                        } else {
                          setSelectedFile(entry.path);
                        }
                      }}
                      className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent/50"
                    >
                      {entry.kind === "dir" ? (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
                      ) : (
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                        {entry.name}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
