import { useEffect, useState, type JSX } from "react";
import { Link, useLocation, useOutletContext, useSearchParams } from "react-router-dom";
import { Check, Copy, Eye, EyeOff, KeyRound, MonitorSmartphone, Plus, Trash2, X } from "lucide-react";
import type { LayoutOutletContext } from "../components/Layout";
import { PageHeader, PageShell, SettingsSection } from "../components/PageHeader";
import { QrCodeImage } from "../components/QrCodeImage";
import { summarizeTokenScopes, TokenScopeDialog } from "../components/TokenScopeDialog";
import { useGravatarEnabled } from "../components/SitePresentation";
import { UserAvatar } from "../components/ui/avatar";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Callout } from "../components/ui/callout";
import { Card, CardHeader, CardDescription, CardContent } from "../components/ui/card";
import { ConfirmDialog } from "../components/ui/confirm-dialog";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Spinner } from "../components/ui/spinner";
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from "../components/ui/table";
import { fetchApi } from "../lib/api";
import { fetchNavigationData } from "../lib/navigation-data";
import { setDisplayTimezone } from "../lib/display-timezone";
import { setDisplayTimeFormat } from "../lib/display-time-format";
import type { JsonObject } from "../lib/json";
import { getTheme, applyTheme, applyThemeIfUnchanged, getThemeRevision, THEMES } from "../lib/theme";
import { isBoolean, isNumber, isString } from "../lib/type-guards";
import { useDisplayTimezone } from "../lib/useDisplayTimezone";
import { useDisplayTimeFormat } from "../lib/useDisplayTimeFormat";
import { copyTextToClipboard, formatDateTime, profilePhoto } from "../lib/utils";

type Account = Readonly<{
  id: string;
  attributes: Readonly<{
    username: string;
    email: string | null;
    "email-verified"?: boolean;
    "must-change-password"?: boolean;
    "avatar-url"?: string;
    theme?: string;
  }>;
}>;

type BrowserSession = Readonly<{
  id: string;
  attributes: Readonly<{
    "created-at": string;
    "last-rotated-at": string | null;
    "expires-at": string;
    "ip-address": string | null;
    "user-agent": string | null;
    current: boolean;
  }>;
}>;

type Token = Readonly<{ id: string; attributes: JsonObject }>;
type Enrollment = Readonly<{ secret: string; "otpauth-url"?: string }>;

type AccountRead<T> = Readonly<{
  data: T | null;
  error: string;
  retry: () => void;
  replace: (data: T) => void;
}>;

// Reads are independent once the account is known. A slow or failed token list
// must never delay the password form or change the reported MFA status.
function useAccountRead<T>(path: string, decode: (value: T) => T): AccountRead<T> {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ path: string; data: T | null; error: string } | null>(null);
  useEffect((): (() => void) => {
    const controller = new AbortController();
    const read = path === "/account/details" && revision === 0 ? fetchNavigationData : fetchApi;
    void read<T>(path, { signal: controller.signal })
      .then((value): void => {
        if (!controller.signal.aborted) setResult({ path, data: decode(value), error: "" });
      })
      .catch((reason: unknown): void => {
        if (!controller.signal.aborted) {
          setResult({ path, data: null, error: reason instanceof Error ? reason.message : "Request failed" });
        }
      });
    return (): void => {
      controller.abort();
    };
  }, [path, revision, decode]);
  return {
    data: result?.path === path ? result.data : null,
    error: result?.path === path ? result.error : "",
    retry: (): void => {
      setResult(null);
      setRevision((current): number => current + 1);
    },
    replace: (data): void => {
      setResult({ path, data, error: "" });
    },
  };
}

function ReadStatus({
  label,
  error,
  retry,
  retryLabel,
}: Readonly<{ label: string; error: string; retry: () => void; retryLabel: string }>): JSX.Element {
  return error === "" ? (
    <div
      role="status"
      aria-label={`Loading ${label}`}
      className="flex items-center gap-2 py-2 text-sm text-muted-foreground"
    >
      <Spinner className="size-4" /> Loading {label}…
    </div>
  ) : (
    <Callout
      tone="danger"
      role="alert"
      title={`Could not load ${label}`}
      actions={
        <Button variant="outline" size="sm" onClick={retry}>
          {retryLabel}
        </Button>
      }
    >
      {error}
    </Callout>
  );
}

type Action = Readonly<{
  pending: boolean;
  message: JSX.Element | null;
  run: (work: () => Promise<string>) => Promise<void>;
  clear: () => void;
}>;

// Form feedback belongs beside the action that triggered it, even when
// another section is loading or being edited at the same time.
function useAccountAction(): Action {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed: boolean } | null>(null);
  const clear = (): void => {
    setNotice(null);
  };
  return {
    pending,
    clear,
    message:
      notice === null ? null : (
        <p
          role={notice.failed ? "alert" : "status"}
          className={notice.failed ? "text-sm text-destructive" : "text-sm text-success-text"}
        >
          {notice.text}
        </p>
      ),
    run: async (work): Promise<void> => {
      if (pending) return;
      setPending(true);
      clear();
      try {
        const text = await work();
        if (text !== "") setNotice({ text, failed: false });
      } catch (reason: unknown) {
        setNotice({ text: reason instanceof Error ? reason.message : "Request failed", failed: true });
      } finally {
        setPending(false);
      }
    },
  };
}

async function updateAccount(attributes: JsonObject): Promise<{ data: Account }> {
  return fetchApi("/account/update", { method: "PATCH", body: JSON.stringify({ data: { attributes } }) });
}

function ProfileCard({ account, onSaved }: Readonly<{ account: Account; onSaved: () => void }>): JSX.Element {
  const gravatar = useGravatarEnabled();
  const [saved, setSaved] = useState(account.attributes);
  const photo = profilePhoto(saved);
  const [username, setUsername] = useState(saved.username);
  const [email, setEmail] = useState(saved.email ?? "");
  const save = useAccountAction();
  const verification = useAccountAction();
  const emailEdited = email !== (saved.email ?? "");
  const dirty = emailEdited || username !== saved.username;

  async function saveProfile(): Promise<string> {
    const { data } = await updateAccount({ username, email: email === "" ? null : email });
    setSaved(data.attributes);
    setUsername(data.attributes.username);
    setEmail(data.attributes.email ?? "");
    verification.clear();
    onSaved();
    return "Profile updated";
  }

  return (
    <section id="profile" className="scroll-mt-20">
      <SettingsSection
        title="Profile"
        description={
          <span className="flex items-center gap-3">
            <UserAvatar name={saved.username} src={photo} className="size-10 text-sm" />
            <span>
              <strong className="block text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                {saved.username}
              </strong>
              {gravatar && photo !== "" && (
                <>
                  Edit your avatar on{" "}
                  <a
                    href="https://gravatar.com"
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    Gravatar
                  </a>
                  .
                </>
              )}
            </span>
          </span>
        }
      >
        <form
          className="@container space-y-4"
          onSubmit={(event): void => {
            event.preventDefault();
            if (dirty) void save.run(saveProfile);
          }}
        >
          <div className="grid gap-4 @md:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-sm font-medium" htmlFor="account-username">
              Username
              <Input
                required
                id="account-username"
                name="username"
                autoComplete="username"
                spellCheck={false}
                disabled={save.pending}
                value={username}
                onInput={(event): void => {
                  save.clear();
                  setUsername(event.currentTarget.value);
                }}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm font-medium" htmlFor="account-email">
              Email
              <Input
                id="account-email"
                name="email"
                autoComplete="email"
                spellCheck={false}
                type="email"
                disabled={save.pending}
                value={email}
                placeholder="Optional"
                onInput={(event): void => {
                  save.clear();
                  setEmail(event.currentTarget.value);
                }}
              />
            </label>
          </div>
          <div id="email-verification" className="scroll-mt-20 space-y-2">
            {emailEdited ? (
              <p className="text-sm text-muted-foreground">Save your profile to update your email address.</p>
            ) : saved.email ? (
              saved["email-verified"] === true ? (
                <span className="flex items-center gap-1.5 text-sm text-success-text">
                  <Check className="size-4" /> Email verified
                </span>
              ) : (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <p className="min-w-0 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                    {saved.email} is not verified.
                  </p>
                  <Button
                    variant="link"
                    size="sm"
                    className="px-0"
                    disabled={verification.pending || save.pending}
                    onClick={(): void => {
                      void verification.run(async (): Promise<string> => {
                        await fetchApi("/account/email/verification", { method: "POST" });
                        return "Verification email sent. Check your inbox to confirm this address.";
                      });
                    }}
                  >
                    {verification.pending ? "Sending…" : "Send verification email"}
                  </Button>
                </div>
              )
            ) : null}
            {!emailEdited && verification.message}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" disabled={save.pending || !dirty}>
              {save.pending ? "Saving…" : "Save Profile"}
            </Button>
            {dirty && (
              <Button
                variant="ghost"
                disabled={save.pending}
                onClick={(): void => {
                  setUsername(saved.username);
                  setEmail(saved.email ?? "");
                  save.clear();
                }}
              >
                Discard changes
              </Button>
            )}
            {save.message}
          </div>
        </form>
      </SettingsSection>
    </section>
  );
}

function AppearanceCard({ account }: Readonly<{ account: Account }>): JSX.Element {
  const [themeId, setThemeId] = useState(getTheme(account.attributes.theme).id);
  const save = useAccountAction();
  const timezone = useDisplayTimezone();
  const timeFormat = useDisplayTimeFormat();

  function chooseTheme(next: string): void {
    const selected = applyTheme(next);
    const revision = getThemeRevision();
    setThemeId(selected);
    void save.run(async (): Promise<string> => {
      try {
        const { data } = await updateAccount({ theme: selected });
        const persisted = getTheme(data.attributes.theme ?? selected).id;
        setThemeId(persisted);
        if (selected !== persisted) applyThemeIfUnchanged(persisted, revision);
        return "Theme updated";
      } catch (error: unknown) {
        setThemeId(themeId);
        applyThemeIfUnchanged(themeId, revision);
        throw error;
      }
    });
  }
  return (
    <section id="appearance" className="scroll-mt-20">
      <SettingsSection
        title="Appearance"
        description="Your theme follows your account. Time settings apply to this browser."
      >
        <div className="@container space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="account-theme" className="text-sm font-medium">
              Theme
            </label>
            <Select
              id="account-theme"
              name="theme"
              autoComplete="off"
              value={themeId}
              disabled={save.pending}
              onValueChange={chooseTheme}
            >
              {(["light", "dark"] as const).map(
                (mode): JSX.Element => (
                  <optgroup key={mode} label={mode === "light" ? "Light themes" : "Dark themes"}>
                    {THEMES.filter((theme): boolean => theme.mode === mode).map(
                      (theme): JSX.Element => (
                        <option key={theme.id} value={theme.id}>
                          {theme.label}
                        </option>
                      ),
                    )}
                  </optgroup>
                ),
              )}
            </Select>
          </div>
          <div className="grid gap-4 @md:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="account-timezone" className="text-sm font-medium">
                Timezone
              </label>
              <Select
                id="account-timezone"
                name="timezone"
                autoComplete="off"
                value={timezone}
                onValueChange={(value): void => {
                  setDisplayTimezone(value === "utc" ? "utc" : "local");
                }}
              >
                <option value="local">Browser timezone</option>
                <option value="utc">UTC</option>
              </Select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="account-time-format" className="text-sm font-medium">
                Time format
              </label>
              <Select
                id="account-time-format"
                name="time-format"
                autoComplete="off"
                value={timeFormat}
                onValueChange={(value): void => {
                  setDisplayTimeFormat(value === "12" ? "12" : "24");
                }}
              >
                <option value="24">24-hour (14:30)</option>
                <option value="12">12-hour (2:30 PM)</option>
              </Select>
            </div>
          </div>
          {save.message ?? (
            <p role="status" className="text-xs text-muted-foreground">
              {save.pending ? "Saving theme…" : "Changes save automatically."}
            </p>
          )}
        </div>
      </SettingsSection>
    </section>
  );
}

type SessionList = { data: BrowserSession[] };
function readSessions(result: SessionList): SessionList {
  if (!Array.isArray(result.data)) throw new Error("Missing session list.");
  return result;
}

function SessionsCard(): JSX.Element {
  const sessions = useAccountRead("/account/sessions", readSessions);
  const [selected, setSelected] = useState<BrowserSession | null>(null);
  const revoke = useAccountAction();
  useDisplayTimeFormat();
  useDisplayTimezone();

  async function revokeSession(): Promise<string> {
    if (selected === null || selected.attributes.current || sessions.data === null) return "";
    try {
      await fetchApi(`/account/sessions/${encodeURIComponent(selected.id)}`, { method: "DELETE" });
      sessions.replace({ data: sessions.data.data.filter((session): boolean => session.id !== selected.id) });
      return "Session revoked";
    } finally {
      setSelected(null);
    }
  }

  return (
    <Card id="sessions" className="scroll-mt-20">
      <CardHeader>
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <MonitorSmartphone className="size-4" /> Sessions
        </h2>
        <CardDescription>
          Review the IP address and browser recorded when you signed in. Revoke any session you don’t recognize.
        </CardDescription>
      </CardHeader>
      <CardContent className="@container space-y-3">
        {revoke.message}
        {sessions.data === null ? (
          <ReadStatus
            label="browser sessions"
            error={sessions.error}
            retry={sessions.retry}
            retryLabel="Retry sessions"
          />
        ) : sessions.data.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">No active browser sessions. API tokens are listed separately.</p>
        ) : (
          <Table aria-label="Browser sessions" scrollLabel="Browser session list" className="@max-2xl:block">
            <TableHeader className="@max-2xl:sr-only">
              <TableRow>
                <TableHead>Session</TableHead>
                <TableHead>Activity</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="@max-2xl:block">
              {sessions.data.data.map(
                ({ id, attributes: info }): JSX.Element => (
                  <TableRow key={id} className="@max-2xl:grid @max-2xl:gap-2 @max-2xl:py-4 @max-2xl:*:p-0">
                    <TableCell className="min-w-0 whitespace-normal">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="font-mono text-sm font-medium [overflow-wrap:anywhere]"
                          title={`Session id ${id}`}
                        >
                          {info["ip-address"] ?? "Unknown IP"}
                        </span>
                        {info.current && <Badge variant="secondary">Current</Badge>}
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Created {formatDateTime(info["created-at"], "Unknown")}
                      </p>
                      {info["user-agent"] ? (
                        <details className="mt-1 max-w-sm text-xs">
                          <summary className="w-fit cursor-pointer text-primary hover:underline">
                            Browser details
                          </summary>
                          <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">{info["user-agent"]}</p>
                        </details>
                      ) : (
                        <p className="text-xs text-muted-foreground">Unknown device</p>
                      )}
                    </TableCell>
                    <TableCell className="space-y-1 whitespace-normal text-xs text-muted-foreground">
                      <p>
                        {info["last-rotated-at"] === null
                          ? "Not rotated yet"
                          : `Last rotated ${formatDateTime(info["last-rotated-at"], "Unknown")}`}
                      </p>
                      <p>Expires {formatDateTime(info["expires-at"], "Unknown")}</p>
                    </TableCell>
                    <TableCell className="text-right @max-2xl:text-left @max-2xl:empty:hidden">
                      {!info.current && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="hover:border-destructive/50"
                          disabled={revoke.pending}
                          aria-label={`Revoke session ${id}`}
                          onClick={(): void => {
                            setSelected({ id, attributes: info });
                          }}
                        >
                          <Trash2 data-icon="inline-start" className="text-destructive" /> Revoke session
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ),
              )}
            </TableBody>
          </Table>
        )}
        <ConfirmDialog
          open={selected !== null}
          onOpenChange={(open): void => {
            if (!open && !revoke.pending) setSelected(null);
          }}
          title="Revoke browser session?"
          description={
            selected === null ? null : (
              <span className="[overflow-wrap:anywhere]">
                This signs out the session from {selected.attributes["ip-address"] ?? "an unknown IP"} created{" "}
                {formatDateTime(selected.attributes["created-at"], "Unknown")}. Your current session stays active.
              </span>
            )
          }
          confirmText="Revoke session"
          loading={revoke.pending}
          onConfirm={async (): Promise<void> => revoke.run(revokeSession)}
        />
      </CardContent>
    </Card>
  );
}

function SecretField({
  id,
  label,
  value,
  onInput,
  kind = "current-password",
  invalid = false,
}: Readonly<{
  id: string;
  label: string;
  value: string;
  onInput: (value: string) => void;
  kind?: "current-password" | "new-password" | "one-time-code";
  invalid?: boolean;
}>): JSX.Element {
  const code = kind === "one-time-code";
  return (
    <div className="space-y-1.5">
      <label className="text-sm font-medium" htmlFor={id}>
        {label}
      </label>
      <Input
        required
        id={id}
        name={id}
        type={code ? "text" : "password"}
        autoComplete={kind}
        {...(code
          ? ({ inputMode: "numeric", placeholder: "6-digit code", pattern: "[0-9]{6}", maxLength: 6 } as const)
          : {})}
        aria-invalid={invalid}
        value={value}
        onInput={(event): void => {
          onInput(event.currentTarget.value);
        }}
        onChange={(event): void => {
          onInput(event.target.value);
        }}
      />
    </div>
  );
}

function PasswordCard({ onChanged }: Readonly<{ onChanged: () => void }>): JSX.Element {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const change = useAccountAction();
  const mismatch = confirmation !== "" && next !== confirmation;

  async function changePassword(): Promise<string> {
    await fetchApi("/account/password", {
      method: "PATCH",
      body: JSON.stringify({
        data: {
          type: "users",
          attributes: {
            current_password: current,
            password: next,
            password_confirmation: confirmation,
          },
        },
      }),
    });
    setCurrent("");
    setNext("");
    setConfirmation("");
    onChanged();
    return "";
  }

  return (
    <section id="password" className="scroll-mt-20">
      <SettingsSection
        title="Password"
        description="Changing your password revokes browser sessions and personal API tokens. Update any automation that uses them."
      >
        <form
          className="@container space-y-4"
          onSubmit={(event): void => {
            event.preventDefault();
            if (!mismatch) void change.run(changePassword);
          }}
        >
          <SecretField id="account-current-password" label="Current password" value={current} onInput={setCurrent} />
          <div className="grid gap-4 @md:grid-cols-2">
            <SecretField
              id="account-new-password"
              kind="new-password"
              label="New password"
              value={next}
              onInput={setNext}
            />
            <SecretField
              id="account-confirm-password"
              kind="new-password"
              label="Confirm new password"
              value={confirmation}
              onInput={setConfirmation}
              invalid={mismatch}
            />
          </div>
          {mismatch && (
            <p role="alert" className="text-sm text-destructive">
              Passwords do not match
            </p>
          )}
          {change.message}
          <Button type="submit" disabled={change.pending || mismatch}>
            {change.pending ? "Changing…" : "Change Password"}
          </Button>
        </form>
      </SettingsSection>
    </section>
  );
}

type MfaStatus = { data: { attributes: { enabled: boolean } } };
function readMfa(value: MfaStatus): MfaStatus {
  if (!isBoolean(value.data?.attributes?.enabled)) throw new Error("Missing MFA status.");
  return value;
}

function MfaInstructions({
  enabled,
  enrollment,
}: Readonly<{ enabled: boolean; enrollment: Enrollment | null }>): JSX.Element {
  return enabled ? (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <Badge variant="secondary">Enabled</Badge>
      <span>Your account requires an authenticator code at sign in.</span>
    </div>
  ) : enrollment !== null ? (
    <div className="flex flex-wrap items-center gap-4">
      {enrollment["otpauth-url"] !== undefined && (
        <div className="w-48 max-w-full overflow-hidden rounded-lg border p-1">
          <QrCodeImage value={enrollment["otpauth-url"]} className="h-auto w-full" />
        </div>
      )}
      <div className="min-w-0 flex-1 basis-52 space-y-2">
        <p>
          {enrollment["otpauth-url"] !== undefined
            ? "Scan the QR code or enter this setup key in your authenticator app."
            : "Enter this setup key in your authenticator app."}
        </p>
        <code className="block break-all rounded-md bg-muted p-2 text-sm select-all">{enrollment.secret}</code>
      </div>
    </div>
  ) : (
    <p>MFA is not enabled on this account.</p>
  );
}

function MfaInputs({
  enabled,
  verifying,
  code,
  password,
  setCode,
  setPassword,
}: Readonly<{
  enabled: boolean;
  verifying: boolean;
  code: string;
  password: string;
  setCode: (code: string) => void;
  setPassword: (password: string) => void;
}>): JSX.Element {
  return (
    <div className={enabled ? "grid gap-4 @md:grid-cols-2" : undefined}>
      {!verifying && (
        <SecretField
          id={enabled ? "mfa-disable-password" : "mfa-enrollment-password"}
          label={enabled ? "Current password to disable MFA" : "Current password to set up MFA"}
          value={password}
          onInput={setPassword}
        />
      )}
      {(enabled || verifying) && (
        <SecretField
          id={enabled ? "mfa-disable-code" : "mfa-enrollment-code"}
          kind="one-time-code"
          label={enabled ? "Authenticator code to disable MFA" : "Verification code"}
          value={code}
          onInput={setCode}
        />
      )}
    </div>
  );
}

function MfaCard(): JSX.Element {
  const status = useAccountRead("/account/mfa", readMfa);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const action = useAccountAction();
  const enabled = status.data?.data.attributes.enabled === true;
  const verifying = enrollment !== null;

  function reset(): void {
    setEnrollment(null);
    setCode("");
    setPassword("");
    action.clear();
  }

  async function save(): Promise<string> {
    if (!enabled && !verifying) {
      const result = await fetchApi<{ data: { attributes: Enrollment } }>("/account/mfa/enroll", {
        method: "POST",
        body: JSON.stringify({ data: { attributes: { current_password: password } } }),
      });
      setEnrollment(result.data.attributes);
      setPassword("");
      return "";
    }
    await fetchApi(enabled ? "/account/mfa" : "/account/mfa/verify", {
      method: enabled ? "DELETE" : "POST",
      body: JSON.stringify({ data: { attributes: enabled ? { code, current_password: password } : { code } } }),
    });
    reset();
    status.replace({ data: { attributes: { enabled: !enabled } } });
    return enabled ? "Multi-factor authentication disabled" : "Multi-factor authentication enabled";
  }
  const canSubmit = (verifying || password.trim() !== "") && ((!enabled && !verifying) || /^\d{6}$/.test(code));
  return (
    <section id="mfa" className="scroll-mt-20">
      <SettingsSection
        title="Multi-factor authentication"
        description="Use a code from your authenticator app each time you sign in."
      >
        {status.data === null ? (
          <ReadStatus label="MFA status" error={status.error} retry={status.retry} retryLabel="Retry MFA status" />
        ) : (
          <form
            className="@container space-y-4"
            onSubmit={(event): void => {
              event.preventDefault();
              if (canSubmit) void action.run(save);
            }}
          >
            <MfaInstructions enabled={enabled} enrollment={enrollment} />
            <MfaInputs
              enabled={enabled}
              verifying={verifying}
              code={code}
              password={password}
              setCode={setCode}
              setPassword={setPassword}
            />
            {action.message}
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                variant={enabled ? "destructive" : "default"}
                disabled={action.pending || !canSubmit}
              >
                {action.pending && <Spinner data-icon="inline-start" />}
                {enabled ? "Disable MFA" : verifying ? "Verify and enable MFA" : "Set up MFA"}
              </Button>
              {verifying && (
                <Button variant="outline" disabled={action.pending} onClick={reset}>
                  Cancel
                </Button>
              )}
            </div>
          </form>
        )}
      </SettingsSection>
    </section>
  );
}

type TokenPage = {
  data: Token[];
  meta?: { pagination?: { "next-page"?: number | null } };
};

function readTokens(result: TokenPage): TokenPage {
  if (!Array.isArray(result.data)) throw new Error("Missing API token list.");
  return result;
}

function TokenSecret({ secret, onDismiss }: Readonly<{ secret: string; onDismiss: () => void }>): JSX.Element {
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  useEffect((): (() => void) | undefined => {
    if (copied !== true) return undefined;
    const timer = window.setTimeout((): void => {
      setCopied(null);
    }, 2000);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [copied]);
  return (
    <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4">
      <div className="flex items-start justify-between gap-2">
        <p role="status" className="text-sm font-medium">
          Token created. Save it now. You can’t retrieve it later.
        </p>
        <Button variant="ghost" size="icon-sm" onClick={onDismiss} aria-label="Dismiss token notification">
          <X />
        </Button>
      </div>
      {visible && (
        <code className="block break-all rounded-md border bg-background p-3 text-xs select-all">{secret}</code>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          onClick={async (): Promise<void> => {
            const success = await copyTextToClipboard(secret);
            setCopied(success);
          }}
        >
          {copied === true ? <Check /> : <Copy />}
          {copied === true ? "Copied" : "Copy token"}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={(): void => {
            setVisible(!visible);
          }}
        >
          {visible ? <EyeOff /> : <Eye />}
          {visible ? "Hide token" : "Show token"}
        </Button>
      </div>
      {copied === false && (
        <p role="alert" className="text-sm text-destructive">
          Could not copy token. Show it and copy it manually.
        </p>
      )}
    </div>
  );
}

function tokenDescription(token: Token): string {
  const value = token.attributes["description"];
  return isString(value) && value.trim() !== "" ? value : "No description";
}

function tokenDate(value: unknown, fallback: string): string {
  return isString(value) ? formatDateTime(value, "Unknown") : fallback;
}

function nextTokenPage(data: TokenPage | null, page: number): number | null {
  const next = data?.meta?.pagination?.["next-page"];
  return isNumber(next) && Number.isSafeInteger(next) && next > page ? next : null;
}

function TokensCard({ userId }: Readonly<{ userId: string }>): JSX.Element {
  const [page, setPage] = useState(1);
  const path = `/users/${encodeURIComponent(userId)}/authentication-tokens`;
  const { data, error, retry, replace } = useAccountRead(
    page === 1 ? path : `${path}?page[number]=${page}`,
    readTokens,
  );
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<{ id: string; secret: string } | null>(null);
  const [selected, setSelected] = useState<Token | null>(null);
  const action = useAccountAction();
  const nextPage = nextTokenPage(data, page);
  const canAdvance = nextPage !== null;
  useDisplayTimeFormat();
  useDisplayTimezone();

  function created(token: Token): void {
    const secret = token.attributes["token"];
    setIssued(isString(secret) && secret !== "" ? { id: token.id, secret } : null);
    action.clear();
    if (page === 1) retry();
    else setPage(1);
  }

  async function deleteToken(): Promise<string> {
    if (selected === null || data === null) return "";
    try {
      await fetchApi(`/authentication-tokens/${encodeURIComponent(selected.id)}`, { method: "DELETE" });
      if (selected.id === issued?.id) setIssued(null);
      const remaining = data.data.filter((token): boolean => token.id !== selected.id);
      if (canAdvance) retry();
      else if (remaining.length === 0 && page > 1) setPage(page - 1);
      else replace({ ...data, data: remaining });
      return "Token deleted";
    } finally {
      setSelected(null);
    }
  }

  return (
    <Card id="api-tokens" className="scroll-mt-20">
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-72 space-y-1">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <KeyRound className="size-4" /> API Tokens
          </h2>
          <CardDescription>
            Use fine-grained tokens to limit access.{" "}
            <Link to="/app/docs/ai-assistants" className="text-primary underline underline-offset-2 hover:decoration-2">
              Connect an AI assistant
            </Link>
          </CardDescription>
        </div>
        <Button
          onClick={(): void => {
            setCreating(true);
          }}
          disabled={action.pending}
        >
          <Plus data-icon="inline-start" /> New token
        </Button>
      </CardHeader>
      <CardContent className="@container space-y-3">
        {creating && <TokenScopeDialog open={creating} onOpenChange={setCreating} onCreated={created} />}
        {issued !== null && (
          <TokenSecret
            key={issued.id}
            secret={issued.secret}
            onDismiss={(): void => {
              setIssued(null);
            }}
          />
        )}
        {action.message}
        {data === null ? (
          <ReadStatus label="API tokens" error={error} retry={retry} retryLabel="Retry tokens" />
        ) : data.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">No personal API tokens.</p>
        ) : (
          <Table aria-label="Personal API tokens" scrollLabel="API token list" className="@max-3xl:block">
            <TableHeader className="@max-3xl:sr-only">
              <TableRow>
                <TableHead>Description</TableHead>
                <TableHead>Created</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="@max-3xl:block">
              {data.data.map(
                (token): JSX.Element => (
                  <TableRow key={token.id} className="@max-3xl:grid @max-3xl:gap-2 @max-3xl:py-4 @max-3xl:*:p-0">
                    <TableCell className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{tokenDescription(token)}</span>
                        {token.attributes["scopes"] != null ? (
                          <Badge variant="outline">Fine-grained</Badge>
                        ) : (
                          <Badge variant="warning">Full access</Badge>
                        )}
                      </div>
                      <details className="mt-1 max-w-xl text-xs">
                        <summary className="w-fit cursor-pointer text-primary hover:underline">Access details</summary>
                        <p className="mt-1 text-muted-foreground">
                          {summarizeTokenScopes(token.attributes["scopes"], token.attributes["expired-at"])}
                        </p>
                      </details>
                    </TableCell>
                    <TableCell className="whitespace-normal text-xs text-muted-foreground">
                      <span className="@3xl:hidden">Created </span>
                      {tokenDate(token.attributes["created-at"], "Unknown")}
                    </TableCell>
                    <TableCell className="whitespace-normal text-xs text-muted-foreground">
                      <span className="@3xl:hidden">Last used </span>
                      {tokenDate(token.attributes["last-used-at"], "Never")}
                    </TableCell>
                    <TableCell className="whitespace-normal text-xs text-muted-foreground">
                      <span className="@3xl:hidden">Expires </span>
                      {tokenDate(token.attributes["expired-at"], "Never")}
                    </TableCell>
                    <TableCell className="text-right @max-3xl:text-left">
                      <Button
                        variant="outline"
                        size="sm"
                        className="hover:border-destructive/50"
                        aria-label={`Delete token ${token.id}`}
                        disabled={action.pending}
                        onClick={(): void => {
                          setSelected(token);
                        }}
                      >
                        <Trash2 data-icon="inline-start" className="text-destructive" /> Delete
                      </Button>
                    </TableCell>
                  </TableRow>
                ),
              )}
            </TableBody>
          </Table>
        )}
        {(page > 1 || canAdvance) && (
          <div className="flex flex-wrap items-center justify-end gap-3">
            <Button
              variant="outline"
              size="sm"
              disabled={page === 1 || action.pending}
              onClick={(): void => {
                setPage(page - 1);
              }}
            >
              Previous
            </Button>
            <p className="text-xs text-muted-foreground" aria-live="polite">
              Page {page}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={!canAdvance || action.pending}
              onClick={(): void => {
                if (canAdvance) setPage(nextPage);
              }}
            >
              Next
            </Button>
          </div>
        )}
        <ConfirmDialog
          open={selected !== null}
          onOpenChange={(open): void => {
            if (!open && !action.pending) setSelected(null);
          }}
          title="Delete API token?"
          description={
            selected === null ? null : (
              <span className="[overflow-wrap:anywhere]">
                Deleting “{tokenDescription(selected)}” ({selected.id}) stops any automation using it. This can’t be
                undone.
              </span>
            )
          }
          confirmText="Delete token"
          loading={action.pending}
          onConfirm={async (): Promise<void> => action.run(deleteToken)}
        />
      </CardContent>
    </Card>
  );
}

type Details = { data: Account };
function readAccount(value: Details): Details {
  if (!isString(value.data?.id) || !isString(value.data.attributes?.username))
    throw new Error("Missing account details.");
  return value;
}

function VerificationNotice({ account, outcome }: Readonly<{ account: Account; outcome: string }>): JSX.Element {
  if (outcome === "visited") {
    // The return URL alone cannot establish which account was verified.
    return account.attributes["email-verified"] === true ? (
      <Callout role="status" tone="success" title="Your email address is now verified." />
    ) : (
      <Callout role="status" title="Verification link processed. See your profile for the current status." />
    );
  }
  const messages = new Map([
    ["missing", "This verification link was incomplete. Send a new one below."],
    ["expired", "This verification link has expired or was already used. Send a new one below."],
    ["changed", "Your email address changed since this link was sent. Request a new verification email."],
    ["suspended", "Suspended accounts cannot verify their email address."],
  ]);
  return (
    <Callout tone="danger" role="alert" title={messages.get(outcome) ?? "The verification link was not accepted."} />
  );
}

export function AccountSettings(): JSX.Element {
  const location = useLocation();
  const [search, setSearch] = useSearchParams();
  const layout = useOutletContext<LayoutOutletContext | null>();
  const [notice, setNotice] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const { data, error, retry } = useAccountRead("/account/details", readAccount);
  const account = data?.data;
  const mustChangePassword = account?.attributes["must-change-password"] === true;

  useEffect((): void => {
    if (account === undefined) return;
    layout?.setMustChangePassword(mustChangePassword);
    applyTheme(getTheme(account.attributes.theme).id);
  }, [account, mustChangePassword, layout?.setMustChangePassword]);

  useEffect((): void => {
    if (account === undefined || !location.hash) return;
    document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: "start" });
  }, [account, location.hash]);

  useEffect((): void => {
    const outcome = search.get("email-verified") === "1" ? "visited" : search.get("email-verification");
    if (outcome !== null) {
      setNotice(outcome);
      setSearch({}, { replace: true });
    }
  }, [search, setSearch]);

  if (account === undefined) {
    return (
      <PageShell variant="form">
        <PageHeader title="Account settings" />
        <ReadStatus label="account settings" error={error} retry={retry} retryLabel="Try again" />
      </PageShell>
    );
  }

  return (
    <PageShell variant="form">
      <PageHeader title="Account settings" />
      {changed && <Callout role="status" tone="success" title="Password changed" />}
      {mustChangePassword ? (
        <Callout role="status" tone="warning" title="Change your temporary password before continuing." />
      ) : (
        <>
          {notice !== null && <VerificationNotice account={account} outcome={notice} />}
          <ProfileCard
            account={account}
            onSaved={(): void => {
              setNotice(null);
            }}
          />
          <AppearanceCard account={account} />
          <SessionsCard />
        </>
      )}
      <PasswordCard
        onChanged={(): void => {
          setChanged(true);
          setNotice(null);
          // A successful password change invalidates existing sessions and
          // tokens. Reload from the server and discard all sensitive form state.
          retry();
        }}
      />
      {!mustChangePassword && (
        <>
          <MfaCard />
          <TokensCard userId={account.id} />
        </>
      )}
    </PageShell>
  );
}
