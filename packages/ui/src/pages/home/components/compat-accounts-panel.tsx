import { useEffect, useId, useState, type FormEvent } from "react";
import { RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type {
  CompatAccountAdminOverview,
  CompatAccountQuotaProbeRequest,
  CompatAccountToggleRequest
} from "@ccr/core/contracts/app";
import { Field } from "../shared/controls";
import { useAppErrorText, useAppNumberLocale, useAppText } from "../shared/i18n";
import { InlineErrorNotice } from "./inline-error-notice";

const providerNames = { agy: "Antigravity", codex: "Codex" } as const;

export function CompatAccountsPanel() {
  const t = useAppText();
  const formatError = useAppErrorText();
  const titleId = useId();
  const [overview, setOverview] = useState<CompatAccountAdminOverview>();
  const [available, setAvailable] = useState(true);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<{ failure: unknown }>();
  const [provider, setProvider] = useState<CompatAccountQuotaProbeRequest["provider"]>("agy");
  const [name, setName] = useState("");
  const [home, setHome] = useState("");

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const result = await window.ccr?.getCompatAccounts?.();
        if (active) {
          setOverview(result);
          setAvailable(result !== undefined);
        }
      } catch (failure) {
        if (active) setError({ failure });
      } finally {
        if (active) setBusy(false);
      }
    }
    void load();
    return () => { active = false; };
  }, []);

  async function run(operation: () => Promise<CompatAccountAdminOverview> | undefined, onSuccess?: () => void) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await operation();
      if (!result) throw new Error("OAuth compatibility account management is unavailable.");
      setOverview(result);
      onSuccess?.();
    } catch (failure) {
      setError({ failure });
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !home.trim()) return;
    void run(
      () => window.ccr?.upsertCompatAccount?.({ provider, name: name.trim(), home: home.trim() }),
      () => { setName(""); setHome(""); }
    );
  }

  const disabled = busy || !available;
  return (
    <section aria-busy={busy} aria-labelledby={titleId} className="border-t border-border/60 px-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold" id={titleId}>{t("OAuth Compat Accounts")}</h2>
        <Button disabled={disabled} onClick={() => void run(() => window.ccr?.getCompatAccounts?.())} size="sm" type="button" variant="outline">
          <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
          {t("Refresh")}
        </Button>
      </div>
      {overview ? (
        <>
          <p className="mt-2 break-all text-xs text-muted-foreground">
            {t("Accounts file")} <code>{overview.accountsFile}</code>
          </p>
          <CompatAccountList
            accounts={overview.accounts}
            disabled={disabled}
            onProbe={(request) => void run(() => window.ccr?.probeCompatAccountQuota?.(request))}
            onToggle={(request) => void run(() => window.ccr?.setCompatAccountEnabled?.(request))}
          />
        </>
      ) : null}
      {!overview && busy ? <p role="status" className="mt-2 text-xs text-muted-foreground">{t("Loading")}</p> : null}
      {!available ? <p className="mt-2 text-xs text-muted-foreground">{t("OAuth compatibility account management is unavailable.")}</p> : null}
      <InlineErrorNotice className="mt-2" message={error ? formatError(error.failure) : ""} />
      <form className="mt-4 flex flex-wrap items-end gap-2" onSubmit={save}>
        <Field className="w-full sm:w-36" label={t("Provider")}>
          <Select disabled={disabled} onValueChange={(value) => setProvider(value === "codex" ? "codex" : "agy")} value={provider}>
            <option value="agy">{providerNames.agy}</option>
            <option value="codex">{providerNames.codex}</option>
          </Select>
        </Field>
        <Field className="w-full sm:w-40" label={t("Account name")}>
          <Input disabled={disabled} onChange={(event) => setName(event.target.value)} required value={name} />
        </Field>
        <Field className="w-full sm:w-auto sm:flex-1 sm:basis-48" label={t("Home directory")}>
          <Input disabled={disabled} onChange={(event) => setHome(event.target.value)} required value={home} />
        </Field>
        <Button disabled={disabled || !name.trim() || !home.trim()} size="sm" type="submit">{t("Save")}</Button>
      </form>
    </section>
  );
}

export function CompatAccountList({ accounts, disabled, onProbe, onToggle }: {
  accounts: CompatAccountAdminOverview["accounts"];
  disabled: boolean;
  onProbe: (request: CompatAccountQuotaProbeRequest) => void;
  onToggle: (request: CompatAccountToggleRequest) => void;
}) {
  const t = useAppText();
  const locale = useAppNumberLocale();
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  if (accounts.length === 0) {
    return (
      <p className="mt-3 rounded-md border border-dashed border-border bg-muted/30 px-3 py-3 text-xs text-muted-foreground">
        {t("등록된 멀티계정이 없으면 기본 로컬 CLI 자격 증명으로 폴백합니다")}
      </p>
    );
  }

  return (
    <ul className="mt-3 divide-y divide-border/60 rounded-md border border-border">
      {accounts.map(({ provider, name, home, cliEnabled, runtime }) => {
        const account = { provider, name };
        const state = runtime.operationalState;
        const label = `${providerNames[provider]} ${name}`;
        return (
          <li className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5" key={`${provider}:${name}`}>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">{providerNames[provider]}</Badge>
                <span className="break-all text-xs font-semibold">{name}</span>
                <Badge variant={state === "ACTIVE" ? "success" : "warning"}>{state}</Badge>
              </div>
              <div className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{home}</div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                {runtime.recentQuotas.length ? runtime.recentQuotas.map((quota) => (
                  <span key={quota.bucket}>
                    {quota.bucket} {quota.usedFraction === null ? t("Unknown") : `${percent.format(quota.usedFraction)} ${t("used")}`}
                  </span>
                )) : t("No recent quota data")}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Switch
                aria-label={`${label} ${t("Enabled")}`}
                checked={cliEnabled}
                disabled={disabled}
                onCheckedChange={(enabled) => onToggle({ ...account, enabled })}
              />
              <Button
                aria-label={`${t("Probe quota")} (${label})`}
                disabled={disabled}
                onClick={() => onProbe(account)}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("Probe quota")}
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
