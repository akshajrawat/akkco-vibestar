import { useEffect, useState } from "react";
import type { UsageRecord } from "../../../core/execution/output/usage";
import { rpc, errorMessage, subscribe } from "../../lib/api";
import { tokenUsage, duration } from "../../lib/format";
import { limitDeltas, readLimits, windowLabel, usageRuntime } from "../../lib/usage";
import { Button } from "../../components/ui/button";
import { useProviders } from "../../hooks/useWorkspace";
import { Activity, RefreshCw, Search } from "lucide-react";
import { EmptyState, ListSkeleton, PageHeader } from "../../components/ui/PageHeader";
import { UsageCharts } from "./UsageCharts";
import { ProviderIcon } from "../../components/ui/ProviderIcon";
import { Select } from "../../components/ui/Select";

export const UsageView = ({
  taskId,
  records,
  runId,
}: {
  taskId?: string;
  records?: UsageRecord[];
  runId?: string;
  openRun?: (row: UsageRecord) => void;
}) => {
  const scoped = !!taskId || !!records;
  const [rows, setRows] = useState(records || []);
  const [selectedRun, setSelectedRun] = useState(runId || "");
  const [expandedRun, setExpandedRun] = useState("");
  const [query, setQuery] = useState("");
  const [loaded, setLoaded] = useState(!!records);
  const [refreshing, setRefreshing] = useState(false);
  const [historyPage, setHistoryPage] = useState({ key: "", index: 0 });
  const { providers, refresh: refreshProviders, loading } = useProviders();
  const [days, setDays] = useState(0);
  const [group, setGroup] = useState("provider");
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [, tick] = useState(0);

  useEffect(() => {
    if (records) {
      setRows(records);
      setLoaded(true);
      setRefreshing(false);
      return;
    }

    let alive = true;
    let fetching = false;

    const fetch = () => {
      if (fetching) {
        return;
      }

      fetching = true;
      setRefreshing(true);
      return rpc<UsageRecord[]>("usage.list", { session_id: taskId })
        .then((r) => {
          if (alive) {
            setRows(r);
            setError("");
            setLoaded(true);
          }
        })
        .catch((e) => {
          if (alive) {
            setError(errorMessage(e));
            setLoaded(true);
          }
        })
        .finally(() => {
          fetching = false;
          if (alive) {
            setRefreshing(false);
          }
        });
    };

    void fetch();
    const timer = setInterval(() => void fetch(), 5000);
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;

    const subscription = subscribe((e) => {
      if (
        ["usage.changed", "changed"].includes(e.event) &&
        (!taskId || !e.session_id || e.session_id === taskId) &&
        !refreshTimer
      ) {
        refreshTimer = setTimeout(() => {
          refreshTimer = undefined;
          void fetch();
        }, 350);
      }
    });

    return () => {
      alive = false;
      clearInterval(timer);
      if (refreshTimer) {
        clearTimeout(refreshTimer);
      }

      void subscription.then((fn) => fn());
    };
  }, [taskId, revision, records]);

  const running = rows.some((r) => r.status === "running");

  useEffect(() => {
    if (!running) {
      return;
    }

    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const cutoff = days
    ? days === 1
      ? new Date().setHours(0, 0, 0, 0)
      : Date.now() - days * 86400000
    : 0;

  const visible = rows.filter(
    (r) =>
      Date.parse(r.started_at) >= cutoff &&
      (!selectedRun || r.id === selectedRun) &&
      (!query ||
        [r.provider, r.model, r.purpose, r.viber_session_id, r.status]
          .join(" ")
          .toLowerCase()
          .includes(query.toLowerCase())) &&
      Object.entries(filters).every(
        ([key, value]) => !value || String(r[key as keyof UsageRecord]) === value,
      ),
  );

  const runtime = visible.reduce((n, r) => n + usageRuntime(r), 0);
  const filterKey = JSON.stringify({ days, selectedRun, query, filters });
  const pageSize = 50;
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  const page = Math.min(historyPage.key === filterKey ? historyPage.index : 0, pages - 1);

  const tokenColumns = (
    [
      "input_tokens",
      "cached_input_tokens",
      "output_tokens",
      "reasoning_tokens",
      "total_tokens",
    ] as const
  ).map((field) => {
    const reported = visible.filter((row) => row[field] != null);
    return {
      field,
      coverage: reported.length,
      total: reported.length ? reported.reduce((sum, row) => sum + row[field]!, 0) : null,
    };
  });

  const tokenScale = Math.max(
    1,
    ...tokenColumns
      .filter((column) => column.field !== "total_tokens")
      .map((column) => column.total ?? 0),
  );

  const groups = new Map<string, { count: number; runtime: number }>();
  for (const row of visible) {
    const key = String(row[group as keyof UsageRecord] || "Unlinked");
    const value = groups.get(key) || { count: 0, runtime: 0 };

    groups.set(key, {
      count: value.count + 1,
      runtime: value.runtime + usageRuntime(row),
    });
  }

  const latest = [
    providers.find((p) => p.provider === "codex")?.subscriptionLimits,
    ...rows
      .filter((r) => r.provider === "codex")
      .flatMap((r) => [readLimits(r.subscription_limits_after), readLimits(r.subscription_limits)]),
  ]
    .filter((v) => v !== undefined)
    .sort((a, b) => Date.parse(b.reportedAt) - Date.parse(a.reportedAt))[0];

  const time = (ms: number) => duration(new Date(0).toISOString(), new Date(ms).toISOString());
  return (
    <div
      className={`usage-panel min-w-0 ${!scoped ? "page px-[clamp(20px,_3vw,_48px)] py-7.5 flex-1 min-h-0 usage-dashboard" : ""}`}
    >
      <PageHeader
        title={taskId ? "Session usage" : "Local AI usage"}
        description="Observed runtime, provider-reported tokens and official subscription snapshots."
        actions={
          <button
            type="button"
            className="ghost-action-button inline-flex items-center gap-1.5 border-0 px-2.5 py-1.5 text-xs font-medium"
            disabled={loading || refreshing}
            onClick={() => {
              setRevision((n) => n + 1);
              void refreshProviders();
            }}
          >
            <RefreshCw
              size={13}
              className={loading || refreshing ? "spinning" : ""}
              aria-hidden="true"
            />
            Refresh
          </button>
        }
      />

      {error && (
        <p
          className="error-box px-3 py-2 mx-0 my-2 text-[12px] whitespace-pre-wrap wrap-anywhere"
          role="alert"
        >
          {error}
        </p>
      )}
      {!loaded && <ListSkeleton label="Loading usage records" />}
      {rows.length > 0 && (
        <>
          {taskId && (
            <label className="usage-run-select">
              Run{" "}
              <Select
                label="Usage run"
                value={selectedRun}
                searchable
                onChange={setSelectedRun}
                options={[
                  { value: "", label: "All session runs" },
                  ...rows.map((r) => ({
                    value: r.id,
                    label: `${r.purpose} · ${r.provider} · ${r.model || "CLI default"}`,
                  })),
                ]}
              />
            </label>
          )}

          {!scoped && (
            <>
              <div className="library-tabs flex gap-1.5 border-b border-b-border mb-[5px]">
                {[
                  [1, "Today"],
                  [7, "7 days"],
                  [30, "30 days"],
                  [0, "All time"],
                ].map(([v, label]) => (
                  <button
                    type="button"
                    key={v}
                    className={days === v ? "selected" : ""}
                    onClick={() => setDays(Number(v))}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="usage-filters flex flex-wrap gap-2.5 mt-3">
                {(["provider", "model", "purpose", "status"] as const).map((key) => (
                  <label key={key}>
                    {key}
                    <Select
                      label={`Usage ${key} filter`}
                      value={filters[key] || ""}
                      searchable
                      onChange={(value) => setFilters({ ...filters, [key]: value })}
                      options={[
                        { value: "", label: "All" },
                        ...[...new Set(rows.map((r) => String(r[key] || "")))]
                          .filter(Boolean)
                          .sort()
                          .map((value) => ({ value, label: value })),
                      ]}
                    />
                  </label>
                ))}
              </div>
            </>
          )}

          <div className="usage-stats grid grid-cols-[repeat(auto-fit,_minmax(135px,_1fr))] mx-0 my-5 gap-3">
            <div>
              <small>Reported total tokens</small>
              <strong>
                {visible.some((row) => row.total_tokens !== null)
                  ? visible.reduce((sum, row) => sum + (row.total_tokens ?? 0), 0).toLocaleString()
                  : "Unavailable"}
              </strong>

              <small>
                {visible.filter((row) => row.total_tokens !== null).length}/{visible.length} runs
                reported totals
              </small>
            </div>

            <div>
              <small>AI runs</small>
              <strong>{visible.length}</strong>
            </div>

            <div>
              <small>Total model runtime</small>
              <strong>{time(runtime)}</strong>
            </div>

            <div>
              <small>Failures</small>
              <strong className={visible.some((r) => r.status === "failed") ? "failure" : ""}>
                {visible.filter((r) => r.status === "failed").length}
              </strong>
            </div>

            <div>
              <small>Cancelled / interrupted</small>
              <strong>
                {visible.filter((r) => ["cancelled", "interrupted"].includes(r.status)).length}
              </strong>
            </div>
          </div>

          <div
            className="usage-tokens grid grid-cols-[repeat(auto-fit,_minmax(135px,_1fr))] mx-0 my-5 gap-3"
            aria-label="Reported token channels"
          >
            {tokenColumns.map(({ field, total, coverage }) => {
              const label = {
                input_tokens: "Input",
                cached_input_tokens: "Cached",
                output_tokens: "Output",
                reasoning_tokens: "Reasoning",
                total_tokens: "Total",
              }[field];

              return (
                <div key={field}>
                  <small>{label}</small>
                  <strong>{total?.toLocaleString() ?? "Unavailable"}</strong>
                  {field !== "total_tokens" && (
                    <div
                      className={`token-channel-track mx-0 my-2.5 overflow-hidden ${total === null ? "unavailable" : ""}`}
                      role="img"
                      aria-label={`${label}: ${total?.toLocaleString() ?? "Unavailable"} tokens · ${coverage}/${visible.length} runs reported`}
                    >
                      <span
                        style={{
                          width: `${((total ?? 0) / tokenScale) * 100}%`,
                        }}
                      />
                    </div>
                  )}

                  <small>
                    {coverage}/{visible.length} runs reported
                  </small>
                </div>
              );
            })}
          </div>

          {visible.length > 0 && (
            <small className="subtle">
              Each token column sums only reported values. Coverage can differ between columns;
              missing totals are not calculated. Bars compare reported values on a common scale.
              Cached and reasoning channels can overlap other channels.
            </small>
          )}
          {!scoped && <UsageCharts rows={visible} />}
          {!scoped && (
            <section className="allowance-panel border border-border-subtle p-5 mx-0 my-6">
              <div className="section-heading">
                <strong>
                  Codex · latest official allowance
                  {latest?.planType ? ` · ${latest.planType}` : ""}
                </strong>
              </div>

              {latest ? (
                <>
                  {latest.windows.map((w) => (
                    <div
                      className={`allowance-window flex items-center gap-3 flex-wrap mx-0 my-3 [font-variant-numeric:tabular-nums] ${w.usedPercent >= 100 ? "failure" : w.usedPercent >= 80 ? "warning" : ""}`}
                      key={w.windowDurationMins}
                    >
                      <span>{windowLabel(w.windowDurationMins)}</span>
                      <progress
                        max={100}
                        value={w.usedPercent}
                        aria-label={`${windowLabel(w.windowDurationMins)} usage`}
                      />
                      <strong>{w.usedPercent}% used</strong>
                      <small>Resets {new Date(w.resetsAt * 1000).toLocaleString()}</small>
                    </div>
                  ))}

                  <small className="subtle">
                    Reported {new Date(latest.reportedAt).toLocaleString()}
                  </small>
                </>
              ) : (
                <p className="subtle">
                  Subscription allowance: Not exposed by CLI or currently unavailable.
                </p>
              )}
              <p className="subtle">Antigravity · Subscription allowance not exposed by CLI</p>
            </section>
          )}

          {!scoped && (
            <details className="usage-additional">
              <summary>Additional breakdowns</summary>
              <div className="library-tabs flex gap-1.5 border-b border-b-border mb-[5px]">
                {["provider", "model", "purpose"].map((key) => (
                  <button
                    type="button"
                    key={key}
                    className={group === key ? "selected" : ""}
                    onClick={() => setGroup(key)}
                  >
                    {key}
                  </button>
                ))}
              </div>

              <div className="usage-breakdown max-w-[640px]">
                {[...groups].map(([key, value]) => (
                  <div key={key}>
                    <strong>{key}</strong>
                    <span>
                      {value.count} runs · {time(value.runtime)}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          )}

          {!scoped && (
            <section className="usage-history mt-7">
              <div className="section-heading">
                <h2>Run history</h2>
                <label className="search-field flex flex-row items-center gap-0 m-0 flex-1 min-w-[220px] relative">
                  <Search size={14} />
                  <input
                    aria-label="Search usage runs"
                    placeholder="Search runs…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
              </div>

              <div className="overflow-auto">
                <table className="usage-table border-collapse text-left text-[12px]">
                  <thead>
                    <tr>
                      {[
                        "Provider / model",
                        "Purpose",
                        "Session",
                        "Duration",
                        "Reported tokens",
                        "Result",
                        "Started",
                      ].map((label) => (
                        <th key={label} scope="col">
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>

                  <tbody>
                    {visible.slice(page * pageSize, (page + 1) * pageSize).map((row) => (
                      <tr key={row.id}>
                        <td>
                          <button
                            className="table-run-link [border:0] p-0 text-left text-foreground underline-offset-4 hover:underline"
                            onClick={() => setExpandedRun(expandedRun === row.id ? "" : row.id)}
                            aria-expanded={expandedRun === row.id}
                          >
                            <ProviderIcon provider={row.provider} model={row.model} size={13} />{" "}
                            {row.provider}
                            <small>{row.model || "CLI default"}</small>
                          </button>
                        </td>
                        <td>{row.purpose}</td>
                        <td>
                          {row.viber_session_id ? row.viber_session_id.slice(0, 8) : "Direct"}
                        </td>
                        <td>{time(usageRuntime(row))}</td>
                        <td title={tokenUsage(row)}>
                          {row.total_tokens?.toLocaleString() ?? "Unavailable"}
                        </td>

                        <td>
                          <span
                            className={`status-chip ${row.status === "completed" ? "success" : row.status === "failed" ? "failure" : "warning"}`}
                          >
                            {row.status}
                          </span>
                        </td>
                        <td>{new Date(row.started_at).toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <nav
                className="usage-pagination flex justify-between items-center flex-wrap gap-3 pt-3.5"
                aria-label="Usage history pages"
              >
                <small>
                  {visible.length
                    ? `Showing ${page * pageSize + 1}–${Math.min((page + 1) * pageSize, visible.length)} of ${visible.length} runs`
                    : "No matching runs"}{" "}
                  · Page {page + 1} of {pages}
                </small>

                <div className="actions flex gap-1.5">
                  <Button
                    size="sm"
                    disabled={page === 0}
                    onClick={() => setHistoryPage({ key: filterKey, index: page - 1 })}
                  >
                    Previous runs
                  </Button>

                  <Button
                    size="sm"
                    disabled={page + 1 >= pages}
                    onClick={() => setHistoryPage({ key: filterKey, index: page + 1 })}
                  >
                    Next runs
                  </Button>
                </div>
              </nav>
            </section>
          )}

          <div className="usage-runs">
            {visible
              .filter((row) => scoped || row.id === expandedRun)
              .map((row) => (
                <details
                  className="usage-run border-b border-b-border-default px-0 py-2.5"
                  key={row.id}
                  open={!scoped ? true : undefined}
                >
                  <summary>
                    <ProviderIcon provider={row.provider} model={row.model} size={16} />
                    <div>
                      <strong>{row.purpose}</strong>
                      <small>
                        {row.provider} · {row.model || "CLI default"} · {row.effort}
                      </small>
                    </div>
                    <span>{time(usageRuntime(row))}</span>
                    <span
                      className={`status-chip ${row.status === "completed" ? "success" : row.status === "failed" ? "failure" : row.status === "running" ? "running" : "warning"}`}
                    >
                      {row.status}
                    </span>
                  </summary>

                  <dl className="repository-facts grid grid-cols-[120px_minmax(0,_1fr)] gap-[6px_12px] mx-0 my-3 text-[12px]">
                    <dt>Started</dt>
                    <dd>{new Date(row.started_at).toLocaleString()}</dd>
                    <dt>Finished</dt>
                    <dd>{row.ended_at ? new Date(row.ended_at).toLocaleString() : "Running"}</dd>
                    <dt>Runtime</dt>
                    <dd>{time(usageRuntime(row))}</dd>
                    <dt>Provider / model</dt>
                    <dd>
                      {row.provider} · {row.model || "CLI default"} · {row.effort}
                    </dd>
                    <dt>Purpose</dt>
                    <dd>{row.purpose}</dd>
                    <dt>Session</dt>
                    <dd>{row.viber_session_id || "Direct"}</dd>
                    <dt>Run ID</dt>
                    <dd>
                      <code>{row.id}</code>
                    </dd>
                    <dt>Tokens</dt>
                    <dd>{tokenUsage(row)}</dd>
                  </dl>

                  {row.error && (
                    <details>
                      <summary className="failure">Run error · details</summary>
                      <pre>{errorMessage(row.error)}</pre>
                    </details>
                  )}

                  {(["subscription_limits", "subscription_limits_after"] as const).map((key) => {
                    const limits = readLimits(row[key]);
                    return (
                      limits && (
                        <div key={key}>
                          <strong>
                            {key === "subscription_limits"
                              ? "Allowance before run"
                              : "Allowance after run"}
                            {limits.planType ? ` · ${limits.planType}` : ""}
                          </strong>

                          {limits.windows.map((w) => (
                            <p key={w.windowDurationMins}>
                              {windowLabel(w.windowDurationMins)} · {w.usedPercent}% used · resets{" "}
                              {new Date(w.resetsAt * 1000).toLocaleString()}
                            </p>
                          ))}
                        </div>
                      )
                    );
                  })}

                  {limitDeltas(row).map((w) => (
                    <p key={w.minutes}>
                      Subscription window usage delta ({windowLabel(w.minutes)}
                      ): {w.delta >= 0 ? "+" : ""}
                      {w.delta} percentage points ({w.before}% → {w.after}%). Shared account
                      activity can also affect this window.
                    </p>
                  ))}

                  {row.provider === "codex" && !limitDeltas(row).length && (
                    <small className="subtle">
                      Window delta unavailable · both snapshots must describe the same subscription
                      window.
                    </small>
                  )}

                  {row.provider === "antigravity" && (
                    <small className="subtle">Subscription allowance not exposed by CLI</small>
                  )}

                  {row.provider === "opencode" && (
                    <small className="subtle">
                      OpenCode Go quota is managed by OpenCode · this run reports native token usage
                      only
                    </small>
                  )}
                </details>
              ))}
          </div>
        </>
      )}

      {!visible.length && loaded && (
        <EmptyState
          icon={<Activity size={26} />}
          title={
            taskId
              ? "No AI usage recorded for this session yet."
              : rows.length
                ? "No runs match these filters."
                : "No AI usage recorded yet."
          }
          description="Your provider invocations will appear here with observed runtime and the token fields they report."
          action={
            rows.length > 0 ? (
              <Button
                onClick={() => {
                  setFilters({});
                  setQuery("");
                  setDays(0);
                  setSelectedRun("");
                }}
              >
                Clear filters
              </Button>
            ) : undefined
          }
        />
      )}
      <small className="subtle block mt-4 wrap-anywhere">
        Local telemetry only · no analytics sent
      </small>
    </div>
  );
};
