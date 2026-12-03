import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useParams, useSearch } from "wouter";
import { ResponsiveContainer, ComposedChart, Line, Scatter, XAxis, YAxis, Tooltip, CartesianGrid, ReferenceLine } from "recharts";
import { Plus, Search, Play, Pause, Pencil, Trash2, X, ChevronDown, ChevronRight, Check, Globe, ShieldCheck, Zap, Lock } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { PageHeader } from "@/components/Layout";
import { StatusBadge, Empty } from "@/components/Panels";
import { fmtAgo, fmtPct, fmtTime } from "@/lib/format";
import {
  Alert,
  Button,
  Field,
  Input,
  Select,
  Textarea,
  badgeStyles,
  buttonStyles,
  cardStyles,
  cn,
  labelStyles,
  sectionTitleStyles,
  tableStyles,
} from "@/components/ui";
import {
  ASSERTION_LABEL,
  ASSERTION_TYPES,
  DEFAULT_FREQUENCY,
  FAILURE_MESSAGE_VAR,
  FREQUENCIES,
  HTTP_METHODS,
  MAX_ASSERTIONS,
  METHODS_WITHOUT_BODY,
  MIN_FAILURE_DURATIONS,
  OPERATORS,
  OPERATOR_LABEL,
  RESULTS_LIMIT,
  RETRY_INTERVAL_MAX_MS,
  RESULT_RANGES,
  TARGET_UNIT,
  daysUntil,
  defaultAssertions,
  emptyForm,
  failureText,
  fmtActual,
  fmtAssertion,
  fmtCertExpiry,
  fmtFrequency,
  formFromTest,
  newAssertionRow,
  nextRowId,
  testTarget,
  toPayload,
  uptimeOf,
  validateForm,
  type AssertionRow,
  type AssertionType,
  type FormErrors,
  type ResultRangeKey,
  type Subtype,
  type SyntheticResult,
  type SyntheticTest,
  type SyntheticTestPayload,
  type TestForm,
  type TestStatus,
} from "@/lib/synthetics";

// ---------- Data access (TanStack Query) ----------
const BASE = "/v1/synthetics/tests";
const keys = {
  all: ["synthetics"] as const,
  list: () => [...keys.all, "list"] as const,
  detail: (id: string) => [...keys.all, "detail", id] as const,
  results: (id: string) => [...keys.all, "results", id] as const,
  resultsRange: (id: string, range: ResultRangeKey) => [...keys.results(id), range] as const,
};

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

function useSyntheticTests() {
  return useQuery({
    queryKey: keys.list(),
    queryFn: () => api<{ tests: SyntheticTest[] }>(BASE).then((r) => r.tests),
    refetchInterval: 15_000,
  });
}

function useSyntheticTest(id: string | undefined, refetch = true) {
  return useQuery({
    queryKey: keys.detail(id ?? ""),
    queryFn: () => api<SyntheticTest>(`${BASE}/${encodeURIComponent(id ?? "")}`),
    enabled: !!id,
    refetchInterval: refetch ? 30_000 : false,
  });
}

function useSyntheticResults(id: string, range: ResultRangeKey) {
  const ms = RESULT_RANGES.find((r) => r.key === range)?.ms ?? 86400_000;
  return useQuery({
    queryKey: keys.resultsRange(id, range),
    queryFn: () => {
      const to = Date.now();
      const qs = new URLSearchParams({ from_ts: String(to - ms), to_ts: String(to), limit: String(RESULTS_LIMIT) });
      return api<{ results: SyntheticResult[] }>(`${BASE}/${encodeURIComponent(id)}/results?${qs}`).then((r) => r.results);
    },
    refetchInterval: range === "7d" ? 60_000 : 30_000,
  });
}

interface Channel {
  id: number;
  kind: string;
  name: string;
}
const channelHandle = (c: Channel) => `@${c.kind === "slack" ? "slack" : "webhook"}-${c.name}`;

function useInvalidateTest() {
  const qc = useQueryClient();
  return (id: string) => {
    qc.invalidateQueries({ queryKey: keys.list() });
    qc.invalidateQueries({ queryKey: keys.detail(id) });
    qc.invalidateQueries({ queryKey: keys.results(id) });
  };
}

// ---------- Small presentational pieces ----------
const PASS_TONE = "bg-green-50 border-green-200 text-green-800";
const FAIL_TONE = "bg-red-50 border-red-200 text-red-700";
const PAUSED_TONE = "bg-amber-50 border-amber-200 text-amber-800";

function SubtypeBadge({ subtype }: { subtype: Subtype }) {
  return <span className={badgeStyles({ tone: "brand", className: "font-semibold" })}>{subtype === "ssl" ? "SSL" : "HTTP"}</span>;
}

function RunStatusBadge({ status }: { status: TestStatus }) {
  return <span className={badgeStyles({ className: status === "live" ? PASS_TONE : PAUSED_TONE })}>{status === "live" ? "Live" : "Paused"}</span>;
}

function ManualBadge() {
  return (
    <span className={badgeStyles()} title="Run manually with Run now. Manual runs do not change the monitor state.">
      manual
    </span>
  );
}

function ResultBadge({ passed }: { passed: boolean }) {
  return (
    <span className={badgeStyles({ className: cn("font-semibold", passed ? PASS_TONE : FAIL_TONE) })}>
      {passed ? <Check size={11} aria-hidden /> : <X size={11} aria-hidden />}
      {passed ? "Passed" : "Failed"}
    </span>
  );
}

function resultMetric(r: SyntheticResult, subtype: Subtype): string {
  if (subtype === "ssl") return r.cert_expires_at !== null ? fmtCertExpiry(r.cert_expires_at) : r.duration_ms !== null ? `${r.duration_ms} ms` : "";
  return r.duration_ms !== null ? `${r.duration_ms} ms` : "";
}

function LastRun({ test }: { test: SyntheticTest }) {
  const r = test.last_result;
  if (!r) return <span className="text-ink-3">Not run yet</span>;
  const metric = resultMetric(r, test.subtype);
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      <ResultBadge passed={r.passed} />
      <span className="text-ink-2" title={fmtTime(r.check_time, true)}>
        {fmtAgo(r.check_time)}
      </span>
      {metric && <span className="text-ink-3">· {metric}</span>}
    </span>
  );
}

// ---------- List ----------
type StatusFilter = "all" | TestStatus;

export function SyntheticList() {
  const search = useSearch();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<StatusFilter>(() => {
    const s = new URLSearchParams(search).get("status");
    return s === "live" || s === "paused" ? s : "all";
  });
  const tests = useSyntheticTests();
  const all = tests.data ?? [];
  const rows = all.filter((t) => (status === "all" || t.status === status) && (!q || t.name.toLowerCase().includes(q.toLowerCase())));
  return (
    <div className="h-full flex flex-col">
      <PageHeader title="Synthetic Tests" sub="HTTP and SSL uptime checks">
        <Link href="/synthetics/tests/create" className={buttonStyles({ variant: "primary" })} data-testid="new-synthetic-test">
          <Plus size={14} /> New test
        </Link>
      </PageHeader>
      <div className="px-5 pt-3 pb-2 flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search size={14} className="absolute left-2.5 top-2 text-ink-3" aria-hidden />
          <Input
            className="w-full pl-8"
            placeholder="Search tests by name"
            aria-label="Search tests by name"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            data-testid="synthetic-search"
          />
        </div>
        <Select aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)} data-testid="synthetic-status-filter">
          <option value="all">All statuses</option>
          <option value="live">Live</option>
          <option value="paused">Paused</option>
        </Select>
      </div>
      <div className="flex-1 min-h-0 overflow-auto px-5 pb-4">
        {tests.error ? (
          <div className="pt-2">
            <Alert>Could not load synthetic tests: {errorMessage(tests.error)}</Alert>
          </div>
        ) : tests.isLoading ? (
          <div className="p-6 text-ink-3">Loading…</div>
        ) : rows.length === 0 ? (
          <Empty title={all.length ? "No tests match" : "No synthetic tests yet"}>
            Synthetic tests check your endpoints and certificates on a schedule and alert your team through monitors when they fail.{" "}
            <Link href="/synthetics/tests/create" className="text-primary">
              Create a test →
            </Link>
          </Empty>
        ) : (
          <>
            <div className="h-8 flex items-center text-[12px] text-ink-2">
              Showing {rows.length} of {all.length}
            </div>
            <div className="overflow-x-auto">
              <table className={tableStyles({ className: "min-w-[760px]" })}>
                <thead>
                  <tr>
                    <th className="w-24">Monitor</th>
                    <th>Name</th>
                    <th className="w-16">Type</th>
                    <th>Target</th>
                    <th className="w-20">Status</th>
                    <th>Last run</th>
                    <th className="w-24 !text-right">Uptime 24h</th>
                    <th className="w-24">Frequency</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((t) => (
                    <tr key={t.public_id} data-testid="synthetic-row">
                      <td>
                        <StatusBadge state={t.overall_state ?? "No Data"} />
                      </td>
                      <td className="max-w-[260px]">
                        <Link href={`/synthetics/tests/${t.public_id}`} className="block truncate text-ink hover:text-primary hover:underline">
                          {t.name}
                        </Link>
                      </td>
                      <td>
                        <SubtypeBadge subtype={t.subtype} />
                      </td>
                      <td className="max-w-[240px]">
                        <span className="block truncate mono text-[12px] text-ink-2" title={testTarget(t)}>
                          {testTarget(t)}
                        </span>
                      </td>
                      <td>
                        <RunStatusBadge status={t.status} />
                      </td>
                      <td>
                        <LastRun test={t} />
                      </td>
                      <td className="text-right tabular-nums">{fmtPct(t.uptime_24h, 2)}</td>
                      <td className="text-ink-2">every {fmtFrequency(t.options.tick_every)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---------- Create / Edit ----------
const FORM_ID = "synthetic-test-form";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={cardStyles({ className: "p-5" })} aria-label={title}>
      <h2 className={sectionTitleStyles({ className: "mb-3" })}>{title}</h2>
      {children}
    </section>
  );
}

const invalidProps = (errors: FormErrors, key: string, id: string) =>
  errors[key] ? { "aria-invalid": true as const, "aria-describedby": `${id}-error` } : { "aria-invalid": false as const };

function Checkbox({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex items-center gap-2 text-[13px] cursor-pointer">
      <input type="checkbox" className="accent-primary" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  );
}

function SubtypePicker({ value, onChange }: { value: Subtype; onChange: (s: Subtype) => void }) {
  const opts: { k: Subtype; label: string; icon: typeof Globe; desc: string }[] = [
    { k: "http", label: "HTTP", icon: Globe, desc: "Request a URL and assert on status code, response time, body or headers" },
    { k: "ssl", label: "SSL", icon: ShieldCheck, desc: "Connect to host:port and assert the TLS certificate is not about to expire" },
  ];
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="group" aria-label="Test type">
      {opts.map((o) => (
        <button
          key={o.k}
          type="button"
          aria-pressed={value === o.k}
          onClick={() => onChange(o.k)}
          className={cardStyles({
            className: cn(
              "p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-brand-400",
              value === o.k ? "border-primary ring-2 ring-brand-100" : "hover:border-brand-400",
            ),
          })}
          data-testid={`synthetic-type-${o.k}`}
        >
          <div className="flex items-center gap-2 font-semibold mb-1">
            <o.icon size={16} className="text-primary" aria-hidden />
            {o.label}
          </div>
          <div className="text-xs text-ink-2">{o.desc}</div>
        </button>
      ))}
    </div>
  );
}

function HeadersEditor({ f, set, errors }: { f: TestForm; set: (p: Partial<TestForm>) => void; errors: FormErrors }) {
  const update = (id: number, p: { key?: string; value?: string }) => set({ headers: f.headers.map((h) => (h.id === id ? { ...h, ...p } : h)) });
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="text-[13px] font-medium text-ink mb-1.5">Headers</legend>
      {f.headers.length === 0 && <p className="text-[12px] text-ink-3">No custom headers.</p>}
      {f.headers.map((h, i) => {
        const err = errors[`header-${h.id}`];
        const id = `header-${h.id}`;
        const nameErr = !!err && (err.startsWith("Header name") || err.startsWith("Duplicate"));
        const keepsHidden = !!h.hidden && !h.value;
        return (
          <div key={h.id}>
            <div className="flex gap-2 items-center">
              <Input
                className="w-48 mono text-xs"
                placeholder="Header name"
                aria-label={`Header ${i + 1} name`}
                value={h.key}
                onChange={(e) => update(h.id, { key: e.target.value })}
                {...(nameErr ? invalidProps(errors, id, id) : {})}
              />
              <Input
                className="flex-1 min-w-0 mono text-xs"
                placeholder={h.hidden ? "•••••••• hidden, leave empty to keep the stored value" : "Value"}
                aria-label={`Header ${i + 1} value`}
                value={h.value}
                onChange={(e) => update(h.id, { value: e.target.value })}
                aria-invalid={!!err && !nameErr}
                aria-describedby={[h.hidden ? `${id}-hint` : "", err && !nameErr ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined}
              />
              {keepsHidden && (
                <span className={badgeStyles({ className: "shrink-0" })} title="Stored value is hidden and will be kept">
                  <Lock size={11} aria-hidden /> hidden
                </span>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove header ${i + 1}`}
                onClick={() => set({ headers: f.headers.filter((x) => x.id !== h.id) })}
              >
                <X />
              </Button>
            </div>
            {h.hidden && (
              <p id={`${id}-hint`} className="sr-only">
                The stored value is hidden from you. Leave it empty to keep it, or type a new value to replace it.
              </p>
            )}
            {err && (
              <p id={`${id}-error`} className="text-[12px] text-alert mt-1">
                {err}
              </p>
            )}
          </div>
        );
      })}
      {errors.headers && <p className="text-[12px] text-alert">{errors.headers}</p>}
      <div>
        <Button type="button" size="sm" onClick={() => set({ headers: [...f.headers, { id: nextRowId(), key: "", value: "" }] })}>
          <Plus /> Add header
        </Button>
      </div>
    </fieldset>
  );
}

const TARGET_DEFAULT: Partial<Record<AssertionType, string>> = { statusCode: "200", responseTime: "5000", certificate: "14" };

function AssertionsEditor({ f, set, errors }: { f: TestForm; set: (p: Partial<TestForm>) => void; errors: FormErrors }) {
  const types = ASSERTION_TYPES[f.subtype];
  const update = (id: number, p: Partial<AssertionRow>) => set({ assertions: f.assertions.map((a) => (a.id === id ? { ...a, ...p } : a)) });
  return (
    <div className="flex flex-col gap-2">
      {f.assertions.map((a, i) => {
        const id = `assertion-${a.id}`;
        const err = errors[id];
        const unit = TARGET_UNIT[a.type];
        const n = i + 1;
        const propertyErr = a.type === "header" && !!err?.startsWith("Header name");
        return (
          <div key={a.id} className="border border-line rounded-md p-2.5 bg-panel" data-testid="assertion-row">
            <div className="flex flex-wrap items-center gap-2">
              <Select
                aria-label={`Assertion ${n} type`}
                value={a.type}
                onChange={(e) => {
                  const type = e.target.value as AssertionType;
                  update(a.id, { type, operator: OPERATORS[type][0], target: TARGET_DEFAULT[type] ?? "", property: "" });
                }}
              >
                {types.map((t) => (
                  <option key={t} value={t}>
                    {ASSERTION_LABEL[t]}
                  </option>
                ))}
                {!types.includes(a.type) && <option value={a.type}>{ASSERTION_LABEL[a.type]}</option>}
              </Select>
              {a.type === "header" && (
                <Input
                  className="w-40 mono text-xs"
                  placeholder="Header name"
                  aria-label={`Assertion ${n} header name`}
                  value={a.property}
                  onChange={(e) => update(a.id, { property: e.target.value })}
                  {...(propertyErr ? invalidProps(errors, id, id) : {})}
                />
              )}
              <Select aria-label={`Assertion ${n} operator`} value={a.operator} onChange={(e) => update(a.id, { operator: e.target.value })}>
                {OPERATORS[a.type].map((o) => (
                  <option key={o} value={o}>
                    {OPERATOR_LABEL[o] ?? o}
                  </option>
                ))}
              </Select>
              <Input
                className={cn("min-w-0", unit || a.type === "statusCode" ? "w-28" : "flex-1 mono text-xs")}
                inputMode={unit || a.type === "statusCode" ? "numeric" : undefined}
                aria-label={`Assertion ${n} target${unit ? ` in ${unit}` : ""}`}
                value={a.target}
                onChange={(e) => update(a.id, { target: e.target.value })}
                {...(err && !propertyErr ? invalidProps(errors, id, id) : {})}
              />
              {unit && <span className="text-[12px] text-ink-3">{unit}</span>}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="ml-auto"
                aria-label={`Remove assertion ${n}`}
                onClick={() => set({ assertions: f.assertions.filter((x) => x.id !== a.id) })}
              >
                <X />
              </Button>
            </div>
            {err && (
              <p id={`${id}-error`} className="text-[12px] text-alert mt-1.5">
                {err}
              </p>
            )}
          </div>
        );
      })}
      {errors.assertions && (
        <p className="text-[12px] text-alert" role="alert">
          {errors.assertions}
        </p>
      )}
      <div>
        <Button
          type="button"
          size="sm"
          disabled={f.assertions.length >= MAX_ASSERTIONS}
          onClick={() => set({ assertions: [...f.assertions, newAssertionRow(types[0], undefined, TARGET_DEFAULT[types[0]] ?? "")] })}
        >
          <Plus /> Add assertion
        </Button>
      </div>
    </div>
  );
}

function RequestSection({ f, set, errors, editing }: { f: TestForm; set: (p: Partial<TestForm>) => void; errors: FormErrors; editing: boolean }) {
  const switchSubtype = (s: Subtype) => {
    if (s === f.subtype) return;
    const tickEvery = f.tickEvery === String(DEFAULT_FREQUENCY[f.subtype]) ? String(DEFAULT_FREQUENCY[s]) : f.tickEvery;
    set({ subtype: s, assertions: defaultAssertions(s), tickEvery });
  };
  return (
    <Section title="Define the request">
      <div className="space-y-4">
        {!editing && <SubtypePicker value={f.subtype} onChange={switchSubtype} />}
        <Field id="name" label="Name" error={errors.name}>
          <Input
            id="name"
            value={f.name}
            onChange={(e) => set({ name: e.target.value })}
            placeholder="API health check"
            {...invalidProps(errors, "name", "name")}
          />
        </Field>
        {f.subtype === "http" ? (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-[140px_1fr] gap-3">
              <Field id="method" label="Method" error={errors.method}>
                <Select id="method" value={f.method} onChange={(e) => set({ method: e.target.value })}>
                  {HTTP_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field id="url" label="URL" error={errors.url}>
                <Input
                  id="url"
                  type="url"
                  className="mono text-xs"
                  value={f.url}
                  onChange={(e) => set({ url: e.target.value })}
                  placeholder="https://example.com/health"
                  {...invalidProps(errors, "url", "url")}
                />
              </Field>
            </div>
            <HeadersEditor f={f} set={set} errors={errors} />
            {!METHODS_WITHOUT_BODY.has(f.method) && (
              <Field id="body" label="Request body" error={errors.body} description="Sent as-is. Add a Content-Type header if the endpoint needs one.">
                <Textarea
                  id="body"
                  className="w-full h-24 mono text-xs"
                  value={f.body}
                  onChange={(e) => set({ body: e.target.value })}
                  {...invalidProps(errors, "body", "body")}
                />
              </Field>
            )}
          </>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px] gap-3">
              <Field id="host" label="Host" error={errors.host}>
                <Input
                  id="host"
                  className="mono text-xs"
                  value={f.host}
                  onChange={(e) => set({ host: e.target.value })}
                  placeholder="example.com"
                  {...invalidProps(errors, "host", "host")}
                />
              </Field>
              <Field id="port" label="Port" error={errors.port}>
                <Input
                  id="port"
                  type="number"
                  min={1}
                  max={65535}
                  value={f.port}
                  onChange={(e) => set({ port: e.target.value })}
                  {...invalidProps(errors, "port", "port")}
                />
              </Field>
            </div>
          </>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
          <Field id="timeout" label="Timeout (seconds)" error={errors.timeout} description="Between 1 and 60.">
            <Input
              id="timeout"
              type="number"
              min={1}
              max={60}
              value={f.timeout}
              onChange={(e) => set({ timeout: e.target.value })}
              {...invalidProps(errors, "timeout", "timeout")}
            />
          </Field>
          <div className="pb-6 flex flex-col gap-2">
            {f.subtype === "http" && (
              <Checkbox checked={f.followRedirects} onChange={(v) => set({ followRedirects: v })}>
                Follow redirects
              </Checkbox>
            )}
            <Checkbox checked={f.acceptSelfSigned} onChange={(v) => set({ acceptSelfSigned: v })}>
              Accept self-signed certificate
            </Checkbox>
          </div>
        </div>
      </div>
    </Section>
  );
}

function ScheduleSection({ f, set, errors }: { f: TestForm; set: (p: Partial<TestForm>) => void; errors: FormErrors }) {
  const custom = !FREQUENCIES.some((x) => String(x.seconds) === f.tickEvery);
  return (
    <Section title="Schedule and retries">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <Field id="tickEvery" label="Run every" error={errors.tickEvery}>
          <Select id="tickEvery" value={f.tickEvery} onChange={(e) => set({ tickEvery: e.target.value })}>
            {FREQUENCIES.map((x) => (
              <option key={x.seconds} value={x.seconds}>
                {x.label}
              </option>
            ))}
            {custom && <option value={f.tickEvery}>{fmtFrequency(Number(f.tickEvery))}</option>}
          </Select>
        </Field>
        <Field id="minFailureDuration" label="Alert after failing for" error={errors.minFailureDuration}>
          <Select id="minFailureDuration" value={f.minFailureDuration} onChange={(e) => set({ minFailureDuration: e.target.value })}>
            {MIN_FAILURE_DURATIONS.map((x) => (
              <option key={x.seconds} value={x.seconds}>
                {x.label}
              </option>
            ))}
            {!MIN_FAILURE_DURATIONS.some((x) => String(x.seconds) === f.minFailureDuration) && (
              <option value={f.minFailureDuration}>{fmtFrequency(Number(f.minFailureDuration))}</option>
            )}
          </Select>
        </Field>
        <Field id="retryCount" label="Retries on failure" error={errors.retryCount}>
          <Select
            id="retryCount"
            value={f.retryCount}
            onChange={(e) => set({ retryCount: e.target.value })}
            {...invalidProps(errors, "retryCount", "retryCount")}
          >
            {[0, 1, 2, 3].map((n) => (
              <option key={n} value={n}>
                {n === 0 ? "No retries" : `${n} ${n === 1 ? "retry" : "retries"}`}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="retryInterval" label="Retry interval (ms)" error={errors.retryInterval} description={`0 to ${RETRY_INTERVAL_MAX_MS} ms between attempts.`}>
          <Input
            id="retryInterval"
            type="number"
            min={0}
            max={RETRY_INTERVAL_MAX_MS}
            step={100}
            disabled={f.retryCount === "0"}
            value={f.retryInterval}
            onChange={(e) => set({ retryInterval: e.target.value })}
            {...invalidProps(errors, "retryInterval", "retryInterval")}
          />
        </Field>
      </div>
    </Section>
  );
}

function NotifySection({ f, set, errors }: { f: TestForm; set: (p: Partial<TestForm>) => void; errors: FormErrors }) {
  const channels = useQuery({ queryKey: ["channels"], queryFn: () => api<{ channels: Channel[] }>("/ui/channels") });
  const append = (s: string) => set({ message: `${f.message.trimEnd()}${f.message.trim() ? " " : ""}${s}\n` });
  return (
    <Section title="Configure the monitor and notifications">
      <div className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px_180px] gap-3">
          <Field id="monitorName" label="Monitor name" error={errors.monitorName} description="Optional. Defaults to the test name.">
            <Input
              id="monitorName"
              value={f.monitorName}
              onChange={(e) => set({ monitorName: e.target.value })}
              placeholder={f.name}
              {...invalidProps(errors, "monitorName", "monitorName")}
            />
          </Field>
          <Field id="priority" label="Priority" error={errors.priority}>
            <Select id="priority" value={f.priority} onChange={(e) => set({ priority: e.target.value })}>
              <option value="">None</option>
              {[1, 2, 3, 4, 5].map((p) => (
                <option key={p} value={p}>
                  P{p}
                </option>
              ))}
            </Select>
          </Field>
          <Field id="renotify" label="Re-notify every (minutes)" error={errors.renotify} description="Optional. Empty means never.">
            <Input
              id="renotify"
              type="number"
              min={1}
              value={f.renotify}
              onChange={(e) => set({ renotify: e.target.value })}
              placeholder="never"
              {...invalidProps(errors, "renotify", "renotify")}
            />
          </Field>
        </div>
        <Field
          id="message"
          label="Notification message"
          error={errors.message}
          description={
            <>
              Mention <span className="mono">@webhook-name</span> or <span className="mono">@slack-name</span> to notify a channel.{" "}
              <span className="mono">{FAILURE_MESSAGE_VAR}</span> inserts the failure reason.
            </>
          }
        >
          <Textarea
            id="message"
            className="w-full h-32 mono text-xs"
            value={f.message}
            onChange={(e) => set({ message: e.target.value })}
            {...invalidProps(errors, "message", "message")}
          />
        </Field>
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-ink-3">Insert:</span>
          <button type="button" className={badgeStyles({ className: "hover:bg-line" })} onClick={() => append(FAILURE_MESSAGE_VAR)}>
            failure message
          </button>
          {(channels.data?.channels ?? []).map((c) => (
            <button
              key={c.id}
              type="button"
              className={badgeStyles({ tone: "brand", className: "hover:bg-brand-200" })}
              onClick={() => append(channelHandle(c))}
            >
              {channelHandle(c)}
            </button>
          ))}
          <Link href="/organization-settings?tab=integrations" className="text-primary">
            Add a webhook or Slack channel →
          </Link>
        </div>
        <Field id="tags" label="Tags" error={errors.tags} description="Comma separated, e.g. team:web, env:prod">
          <Input
            id="tags"
            value={f.tags}
            onChange={(e) => set({ tags: e.target.value })}
            placeholder="team:web, env:prod"
            {...invalidProps(errors, "tags", "tags")}
          />
        </Field>
      </div>
    </Section>
  );
}

export function SyntheticEdit() {
  const { publicId } = useParams<{ publicId?: string }>();
  const editing = !!publicId;
  const [, nav] = useLocation();
  const invalidate = useInvalidateTest();
  const formRef = useRef<HTMLFormElement>(null);
  const existing = useSyntheticTest(publicId, false);
  const [f, setF] = useState<TestForm>(() => emptyForm());
  const [loaded, setLoaded] = useState(!editing);
  const [submitted, setSubmitted] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  useEffect(() => {
    if (existing.data && !loaded) {
      setF(formFromTest(existing.data));
      setLoaded(true);
    }
  }, [existing.data, loaded]);
  const errors = useMemo(() => (submitted ? validateForm(f) : {}), [f, submitted]);
  const set = (p: Partial<TestForm>) => setF((prev) => ({ ...prev, ...p }));
  const save = useMutation({
    mutationFn: (body: SyntheticTestPayload) =>
      publicId ? api<SyntheticTest>(`${BASE}/api/${encodeURIComponent(publicId)}`, { method: "PUT", body }) : api<SyntheticTest>(`${BASE}/api`, { body }),
    onSuccess: (t) => {
      invalidate(t.public_id);
      nav(`/synthetics/tests/${t.public_id}`);
    },
    onError: (e) => setApiError(errorMessage(e)),
  });
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setApiError(null);
    if (Object.keys(validateForm(f)).length) {
      // Wait for the error state to render, then move focus to the first invalid control.
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    save.mutate(toPayload(f, existing.data));
  };
  if (editing && existing.error) {
    return existing.error instanceof ApiError && existing.error.status === 404 ? (
      <Empty title="Test not found">
        <Link href="/synthetics/tests" className="text-primary">
          Back to synthetic tests →
        </Link>
      </Empty>
    ) : (
      <div className="p-6">
        <Alert>Could not load the test: {errorMessage(existing.error)}</Alert>
      </div>
    );
  }
  if (!loaded) return <div className="p-6 text-ink-3">Loading…</div>;
  const errorCount = Object.keys(errors).length;
  return (
    <div className="bg-panel min-h-full">
      <PageHeader title={editing ? "Edit synthetic test" : "New synthetic test"} sub={editing ? existing.data?.name : undefined}>
        <Link href={editing ? `/synthetics/tests/${publicId}` : "/synthetics/tests"} className={buttonStyles()}>
          Cancel
        </Link>
        <Button variant="primary" type="submit" form={FORM_ID} disabled={save.isPending} data-testid="save-synthetic-test">
          {save.isPending ? "Saving…" : editing ? "Save" : "Create"}
        </Button>
      </PageHeader>
      <form id={FORM_ID} ref={formRef} noValidate onSubmit={onSubmit} className="max-w-5xl mx-auto p-4 sm:p-6 space-y-4">
        {apiError && <Alert>{apiError}</Alert>}
        {errorCount > 0 && (
          <Alert>
            Fix {errorCount} {errorCount === 1 ? "problem" : "problems"} below before saving.
          </Alert>
        )}
        <RequestSection f={f} set={set} errors={errors} editing={editing} />
        <Section title="Assertions">
          <p className="text-[12px] text-ink-3 mb-3">The test passes only when every assertion is true.</p>
          <AssertionsEditor f={f} set={set} errors={errors} />
        </Section>
        <ScheduleSection f={f} set={set} errors={errors} />
        <NotifySection f={f} set={set} errors={errors} />
        <div className="flex justify-end gap-2">
          <Link href={editing ? `/synthetics/tests/${publicId}` : "/synthetics/tests"} className={buttonStyles()}>
            Cancel
          </Link>
          <Button variant="primary" type="submit" disabled={save.isPending}>
            {save.isPending ? "Saving…" : editing ? "Save" : "Create"}
          </Button>
        </div>
      </form>
    </div>
  );
}

// ---------- Detail ----------
function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className={cardStyles({ className: "p-4" })}>
      <div className={labelStyles()}>{label}</div>
      <div className="text-[22px] font-semibold tabular-nums mt-1">{value}</div>
      {hint && <div className="text-[12px] text-ink-3 mt-0.5">{hint}</div>}
    </div>
  );
}

function UptimeSummary({ test }: { test: SyntheticTest }) {
  const day = useSyntheticResults(test.public_id, "24h");
  const week = useSyntheticResults(test.public_id, "7d");
  const dayCount = day.data?.length ?? 0;
  const weekCount = week.data?.length ?? 0;
  const up24 = test.uptime_24h ?? uptimeOf(day.data ?? []);
  const up7 = uptimeOf(week.data ?? []);
  const capped = weekCount >= RESULTS_LIMIT;
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <Stat label="Uptime 24h" value={fmtPct(up24, 2)} hint={day.data ? `${dayCount} run${dayCount === 1 ? "" : "s"}` : undefined} />
      <Stat
        label="Uptime 7d"
        value={week.isLoading ? "…" : fmtPct(up7, 2)}
        hint={week.data ? (capped ? `latest ${RESULTS_LIMIT} runs only` : `${weekCount} run${weekCount === 1 ? "" : "s"}`) : undefined}
      />
      <Stat
        label="Last run"
        value={test.last_result ? <ResultBadge passed={test.last_result.passed} /> : <span className="text-ink-3 text-[15px]">Not run yet</span>}
        hint={test.last_result ? fmtTime(test.last_result.check_time, true) : undefined}
      />
      <Stat label="Frequency" value={`every ${fmtFrequency(test.options.tick_every)}`} hint={test.status === "paused" ? "Paused" : undefined} />
    </div>
  );
}

function ResponseTimeChart({ results, test, from, to }: { results: SyntheticResult[]; test: SyntheticTest; from: number; to: number }) {
  const data = useMemo(() => [...results].sort((a, b) => a.check_time - b.check_time).map((r) => ({ t: r.check_time, d: r.duration_ms })), [results]);
  const failed = useMemo(() => results.filter((r) => !r.passed).map((r) => ({ t: r.check_time, d: r.duration_ms ?? 0 })), [results]);
  const limit = test.config.assertions.find((a) => a.type === "responseTime" && a.operator === "lessThan");
  if (!data.length) return <div className="h-[240px] flex items-center justify-center text-ink-3 text-xs">No runs in this time range</div>;
  const tickFmt = (t: number) => (to - from > 2 * 86400_000 ? new Date(t).toLocaleDateString([], { month: "short", day: "numeric" }) : fmtTime(t).slice(0, 5));
  return (
    <div
      className="h-[240px] w-full"
      role="img"
      aria-label={`Response time over the selected range, ${failed.length} failed run${failed.length === 1 ? "" : "s"} highlighted`}
    >
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid stroke="#eceef2" vertical={false} />
          <XAxis
            dataKey="t"
            type="number"
            scale="time"
            domain={[from, to]}
            tickFormatter={tickFmt}
            tick={{ fontSize: 10, fill: "#7d8b96" }}
            axisLine={{ stroke: "#e2e5ea" }}
            tickLine={false}
            minTickGap={40}
          />
          <YAxis dataKey="d" tickFormatter={(v: number) => `${v} ms`} tick={{ fontSize: 10, fill: "#7d8b96" }} axisLine={false} tickLine={false} width={60} />
          <Tooltip
            isAnimationActive={false}
            labelFormatter={(t) => fmtTime(Number(t), true)}
            formatter={(v, name) => [`${v} ms`, name]}
            contentStyle={{ fontSize: 11, padding: "6px 8px", borderRadius: 4, border: "1px solid #e2e5ea" }}
            itemStyle={{ padding: 0 }}
          />
          {limit && (
            <ReferenceLine
              y={Number(limit.target)}
              stroke="#e0414f"
              strokeDasharray="4 3"
              label={{ value: `limit ${limit.target} ms`, fontSize: 10, fill: "#e0414f", position: "insideTopRight" }}
            />
          )}
          <Line name="Response time" dataKey="d" stroke="#7a55d0" strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls />
          <Scatter name="Failed run" data={failed} dataKey="d" fill="#e0414f" isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

function CertificateCard({ test, results }: { test: SyntheticTest; results: SyntheticResult[] }) {
  const latest = [test.last_result, ...results].find((r): r is SyntheticResult => !!r && r.cert_expires_at !== null);
  const min = test.config.assertions.find((a) => a.type === "certificate");
  if (!latest || latest.cert_expires_at === null)
    return <div className="text-ink-3 text-[13px]">No certificate information yet. Run the test to fetch it.</div>;
  const days = daysUntil(latest.cert_expires_at);
  const threshold = min ? Number(min.target) : 14;
  const tone = days < 0 || days <= threshold ? "text-alert" : days <= threshold * 2 ? "text-amber-700" : "text-green-700";
  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
      <div>
        <div className={labelStyles()}>Expires on</div>
        <div className="text-[18px] font-semibold mt-1">
          {new Date(latest.cert_expires_at).toLocaleDateString([], { year: "numeric", month: "short", day: "2-digit" })}
        </div>
      </div>
      <div>
        <div className={labelStyles()}>Days left</div>
        <div className={cn("text-[18px] font-semibold mt-1 tabular-nums", tone)}>{days < 0 ? `expired ${-days}d ago` : days}</div>
      </div>
      <div>
        <div className={labelStyles()}>Alert threshold</div>
        <div className="text-[18px] font-semibold mt-1">{threshold} days</div>
        <div className="text-[12px] text-ink-3">checked {fmtAgo(latest.check_time)}</div>
      </div>
    </div>
  );
}

function AssertionResults({ result }: { result: SyntheticResult }) {
  if (!result.assertions.length) return <div className="text-ink-3 text-xs">No assertion results recorded.</div>;
  return (
    <table className={tableStyles({ className: "bg-white border border-line rounded" })}>
      <thead>
        <tr>
          <th>Assertion</th>
          <th>Actual</th>
          <th className="w-24">Result</th>
        </tr>
      </thead>
      <tbody>
        {result.assertions.map((a, i) => (
          <tr key={i}>
            <td className="mono text-[12px]">{fmtAssertion(a)}</td>
            <td className="mono text-[12px]">{fmtActual(a)}</td>
            <td>
              <ResultBadge passed={a.valid} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RunNowResult({ result, test, onDismiss }: { result: SyntheticResult; test: SyntheticTest; onDismiss: () => void }) {
  const metric = resultMetric(result, test.subtype);
  return (
    <div className={cardStyles({ className: cn("p-4 space-y-3", result.passed ? "border-green-200" : "border-red-200") })} data-testid="run-now-result">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-semibold">Run now result</span>
        <ResultBadge passed={result.passed} />
        {result.source === "manual" && <ManualBadge />}
        {result.status_code !== null && <span className="text-ink-2">HTTP {result.status_code}</span>}
        {metric && <span className="text-ink-2">{metric}</span>}
        <span className="text-ink-3 text-xs">
          {result.attempts} attempt{result.attempts === 1 ? "" : "s"}
        </span>
        <Button variant="ghost" size="icon" className="ml-auto" aria-label="Dismiss run result" onClick={onDismiss}>
          <X />
        </Button>
      </div>
      {!result.passed && failureText(result) && <div className="text-alert text-[13px] break-all">{failureText(result)}</div>}
      <AssertionResults result={result} />
    </div>
  );
}

const PAGE_SIZE = 50;

function ResultsTable({ results, subtype }: { results: SyntheticResult[]; subtype: Subtype }) {
  const [open, setOpen] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE_SIZE);
  if (!results.length) return <div className="px-4 py-6 text-ink-3 text-[13px]">No runs in this time range.</div>;
  const toggle = (id: string) => setOpen((o) => (o === id ? null : id));
  return (
    <>
      <div className="overflow-x-auto">
        <table className={tableStyles({ className: "min-w-[820px]" })}>
          <thead>
            <tr>
              <th className="w-8">
                <span className="sr-only">Expand</span>
              </th>
              <th className="w-40">Time</th>
              <th className="w-24">Result</th>
              <th className="w-24">{subtype === "ssl" ? "Cert" : "Status"}</th>
              <th className="w-24 !text-right">Duration</th>
              <th>Error</th>
              <th className="w-20 !text-right">Attempts</th>
            </tr>
          </thead>
          <tbody>
            {results.slice(0, shown).map((r) => {
              const expanded = open === r.result_id;
              const detailsId = `result-${r.result_id}`;
              const certDays = r.cert_expires_at !== null ? daysUntil(r.cert_expires_at) : null;
              return (
                <Fragment key={r.result_id}>
                  <tr className="cursor-pointer" onClick={() => toggle(r.result_id)} data-testid="synthetic-result-row">
                    <td>
                      <button
                        type="button"
                        className="text-ink-3 hover:text-ink rounded outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
                        aria-expanded={expanded}
                        aria-controls={detailsId}
                        aria-label={`${expanded ? "Hide" : "Show"} assertion results for the run at ${fmtTime(r.check_time, true)}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggle(r.result_id);
                        }}
                      >
                        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      </button>
                    </td>
                    <td className="text-ink-2 whitespace-nowrap">{fmtTime(r.check_time, true)}</td>
                    <td>
                      <span className="inline-flex items-center gap-1">
                        <ResultBadge passed={r.passed} />
                        {r.source === "manual" && <ManualBadge />}
                      </span>
                    </td>
                    <td className="text-ink-2 tabular-nums">
                      {subtype === "ssl" ? (certDays === null ? "—" : certDays < 0 ? "expired" : `${certDays} days`) : (r.status_code ?? "—")}
                    </td>
                    <td className="text-right tabular-nums">{r.duration_ms !== null ? `${r.duration_ms} ms` : "—"}</td>
                    <td className="max-w-[420px]">
                      <span className="block truncate text-alert" title={failureText(r)}>
                        {r.passed ? "" : failureText(r)}
                      </span>
                    </td>
                    <td className="text-right tabular-nums">{r.attempts}</td>
                  </tr>
                  {expanded && (
                    <tr id={detailsId} className="hover:!bg-transparent">
                      <td colSpan={7} className="!h-auto bg-panel py-3">
                        {r.failure_code && (
                          <div className="text-xs text-ink-2 mb-2">
                            Failure code: <span className="mono">{r.failure_code}</span>
                          </div>
                        )}
                        <AssertionResults result={r} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {results.length > shown && (
        <div className="px-4 py-3 flex items-center gap-3 text-[12px] text-ink-2">
          Showing {shown} of {results.length} runs
          <Button size="sm" onClick={() => setShown((s) => s + PAGE_SIZE)}>
            Show {Math.min(PAGE_SIZE, results.length - shown)} more
          </Button>
        </div>
      )}
    </>
  );
}

function RangePicker({ value, onChange }: { value: ResultRangeKey; onChange: (r: ResultRangeKey) => void }) {
  return (
    <div className="inline-flex rounded-md border border-line-strong overflow-hidden" role="group" aria-label="Results time range">
      {RESULT_RANGES.map((r) => (
        <button
          key={r.key}
          type="button"
          aria-pressed={value === r.key}
          onClick={() => onChange(r.key)}
          className={cn(
            "px-3 h-7 text-[12px] font-medium border-l border-line-strong first:border-l-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-400",
            value === r.key ? "bg-brand-100 text-primary" : "bg-white text-ink-2 hover:bg-subtle",
          )}
        >
          {r.label}
        </button>
      ))}
    </div>
  );
}

export function SyntheticDetail() {
  const { publicId } = useParams<{ publicId: string }>();
  const [, nav] = useLocation();
  const qc = useQueryClient();
  const invalidate = useInvalidateTest();
  const [range, setRange] = useState<ResultRangeKey>("24h");
  const [runResult, setRunResult] = useState<SyntheticResult | null>(null);
  const test = useSyntheticTest(publicId);
  const results = useSyntheticResults(publicId, range);
  const rangeMs = RESULT_RANGES.find((r) => r.key === range)?.ms ?? 86400_000;
  // Recomputed with each results refetch so the chart's time axis follows "now".
  const to = results.dataUpdatedAt || Date.now();
  const from = to - rangeMs;
  const run = useMutation({
    mutationFn: () =>
      api<{ results: { public_id: string; result: SyntheticResult | null }[] }>(`${BASE}/trigger`, { body: { tests: [{ public_id: publicId }] } }).then((r) => {
        const hit = r.results.find((x) => x.public_id === publicId) ?? r.results[0];
        if (!hit?.result) throw new Error("The run did not return a result. Try again in a moment.");
        return hit.result;
      }),
    onSuccess: (r) => {
      setRunResult(r);
      invalidate(publicId);
    },
  });
  const setStatus = useMutation({
    mutationFn: (s: TestStatus) => api<boolean>(`${BASE}/${encodeURIComponent(publicId)}/status`, { method: "PUT", body: { new_status: s } }),
    onSuccess: () => invalidate(publicId),
  });
  const del = useMutation({
    mutationFn: () => api<{ deleted_tests: { public_id: string; deleted_at: string }[] }>(`${BASE}/delete`, { body: { public_ids: [publicId] } }),
    onSuccess: () => {
      qc.removeQueries({ queryKey: keys.detail(publicId) });
      qc.removeQueries({ queryKey: keys.results(publicId) });
      qc.invalidateQueries({ queryKey: keys.list() });
      nav("/synthetics/tests");
    },
  });
  if (test.error) {
    return test.error instanceof ApiError && test.error.status === 404 ? (
      <Empty title="Test not found">
        <Link href="/synthetics/tests" className="text-primary">
          Back to synthetic tests →
        </Link>
      </Empty>
    ) : (
      <div className="p-6">
        <Alert>Could not load the test: {errorMessage(test.error)}</Alert>
      </div>
    );
  }
  if (!test.data) return <div className="p-6 text-ink-3">Loading…</div>;
  const t = test.data;
  // Run now answers 429 while the organization's check slots are busy; the API's message says so.
  const actionError = run.error
    ? `Run now failed${run.error instanceof ApiError && run.error.status === 429 ? " (all check slots are busy)" : ""}: ${errorMessage(run.error)}`
    : (setStatus.error ?? del.error) && errorMessage(setStatus.error ?? del.error);
  return (
    <div className="bg-panel min-h-full">
      <PageHeader
        title={
          <span className="flex items-center gap-2 min-w-0">
            <StatusBadge state={t.overall_state ?? "No Data"} />
            <span className="truncate">{t.name}</span>
          </span>
        }
      >
        <Button onClick={() => run.mutate()} disabled={run.isPending} data-testid="run-synthetic-test">
          <Zap size={14} /> {run.isPending ? "Running…" : "Run now"}
        </Button>
        <Button onClick={() => setStatus.mutate(t.status === "live" ? "paused" : "live")} disabled={setStatus.isPending}>
          {t.status === "live" ? (
            <>
              <Pause size={14} /> Pause
            </>
          ) : (
            <>
              <Play size={14} /> Resume
            </>
          )}
        </Button>
        <Link href={`/synthetics/tests/${t.public_id}/edit`} className={buttonStyles()} data-testid="edit-synthetic-test">
          <Pencil size={14} /> Edit
        </Link>
        <Button
          className="text-alert"
          size="icon"
          aria-label="Delete test"
          title="Delete test"
          disabled={del.isPending}
          onClick={() => window.confirm(`Delete the synthetic test "${t.name}" and its monitor?`) && del.mutate()}
        >
          <Trash2 size={14} />
        </Button>
      </PageHeader>
      <div className="p-4 sm:p-6 space-y-4">
        {actionError && <Alert>{actionError}</Alert>}
        <div className={cardStyles({ className: "p-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-[13px]" })}>
          <span className="flex items-center gap-2">
            <SubtypeBadge subtype={t.subtype} />
            <span className="mono text-[12px] break-all">
              {t.subtype === "http" && <span className="text-ink-3">{t.config.request.method ?? "GET"} </span>}
              {testTarget(t)}
            </span>
          </span>
          <span className="flex items-center gap-2">
            <span className="text-ink-3">Status</span>
            <RunStatusBadge status={t.status} />
          </span>
          <span className="flex items-center gap-2">
            <span className="text-ink-3">Monitor</span>
            {t.monitor_id !== null ? (
              <Link href={`/monitors/${t.monitor_id}`} className="inline-flex items-center gap-2 text-primary hover:underline">
                <StatusBadge state={t.overall_state ?? "No Data"} />#{t.monitor_id}
              </Link>
            ) : (
              <span className="text-ink-3">not created yet</span>
            )}
          </span>
          {t.tags.length > 0 && (
            <span className="flex flex-wrap gap-1">
              {t.tags.map((tag) => (
                <span key={tag} className={badgeStyles()}>
                  {tag}
                </span>
              ))}
            </span>
          )}
          {t.creator.name && <span className="text-ink-3">Created by {t.creator.name}</span>}
        </div>
        <div aria-live="polite">{runResult && <RunNowResult result={runResult} test={t} onDismiss={() => setRunResult(null)} />}</div>
        <UptimeSummary test={t} />
        <div className={cardStyles()}>
          <div className="px-4 py-2 border-b border-line flex flex-wrap items-center gap-3">
            <h2 className="font-semibold">{t.subtype === "http" ? "Response time" : "Certificate"}</h2>
            <span className="text-xs text-ink-3">
              {results.data ? `${results.data.length} run${results.data.length === 1 ? "" : "s"}` : ""}
              {results.data && results.data.length >= RESULTS_LIMIT ? ` (latest ${RESULTS_LIMIT} only)` : ""}
            </span>
            <div className="ml-auto">
              <RangePicker value={range} onChange={setRange} />
            </div>
          </div>
          <div className="p-4">
            {results.error ? (
              <Alert>Could not load results: {errorMessage(results.error)}</Alert>
            ) : results.isLoading ? (
              <div className="h-[120px] flex items-center justify-center text-ink-3 text-xs">Loading…</div>
            ) : t.subtype === "http" ? (
              <ResponseTimeChart results={results.data ?? []} test={t} from={from} to={to} />
            ) : (
              <CertificateCard test={t} results={results.data ?? []} />
            )}
          </div>
        </div>
        <div className={cardStyles()}>
          <div className="px-4 py-2 border-b border-line font-semibold">Test runs</div>
          {results.data && <ResultsTable key={range} results={results.data} subtype={t.subtype} />}
        </div>
        <div className={cardStyles({ className: "p-4" })}>
          <div className={sectionTitleStyles({ className: "mb-2" })}>Assertions</div>
          <ul className="space-y-1">
            {t.config.assertions.map((a, i) => (
              <li key={i} className="mono text-[12px] text-ink-2">
                {fmtAssertion(a)}
              </li>
            ))}
          </ul>
        </div>
        {t.message && (
          <div className={cardStyles({ className: "p-4" })}>
            <div className={sectionTitleStyles({ className: "mb-2" })}>Message</div>
            <pre className="mono text-xs whitespace-pre-wrap text-ink-2">{t.message}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
