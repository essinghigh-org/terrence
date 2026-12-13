import { SamlCertificates } from "./saml-certificates";
import { useState } from "react";
import { Select } from "../../components/ui/select";
import { Disclosure } from "../../components/ui/disclosure";
import { Copy } from "lucide-react";
import { SettingsSection } from "../../components/PageHeader";
import { Callout } from "../../components/ui/callout";
import { Label } from "../../components/ui/label";
import { toast } from "../../components/ui/toast";
import { copyTextToClipboard } from "../../lib/utils";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";

/** Registration policy: follow the deployment environment, or force on/off. */
export type LocalSignupMode = "environment" | "enabled" | "disabled";

export function isLocalSignupMode(value: string): value is LocalSignupMode {
  return value === "environment" || value === "enabled" || value === "disabled";
}
export type AuthAdminProps = Readonly<{
  general: Readonly<{
    loading: boolean;
    saving: boolean;
    error: string | null;
    localAuthEnabled: boolean;
    localSignup: LocalSignupMode;
    setLocalSignup: React.Dispatch<React.SetStateAction<LocalSignupMode>>;
    setLocalAuthEnabled: React.Dispatch<React.SetStateAction<boolean>>;
    trustedClientIpHeaders: string;
    setTrustedClientIpHeaders: React.Dispatch<React.SetStateAction<string>>;
    persistedLocalAuthEnabled: boolean | null;
    persistedSamlEnabled: boolean | null;
    persistedOidcEnabled: boolean | null;
    persistedLdapEnabled: boolean | null;
    handleSave: (event: React.SyntheticEvent) => Promise<void>;
  }>;
  saml: Readonly<{
    loading: boolean;
    saving: boolean;
    error: string | null;
    enabled: boolean;
    setEnabled: React.Dispatch<React.SetStateAction<boolean>>;
    debug: boolean;
    setDebug: React.Dispatch<React.SetStateAction<boolean>>;
    linkByEmail: boolean;
    setLinkByEmail: React.Dispatch<React.SetStateAction<boolean>>;
    ssoUrl: string;
    setSsoUrl: React.Dispatch<React.SetStateAction<string>>;
    idpEntityId: string;
    setIdpEntityId: React.Dispatch<React.SetStateAction<string>>;
    sloUrl: string;
    setSloUrl: React.Dispatch<React.SetStateAction<string>>;
    idpCert: string;
    setIdpCert: React.Dispatch<React.SetStateAction<string>>;
    attrUsername: string;
    setAttrUsername: React.Dispatch<React.SetStateAction<string>>;
    attrGroups: string;
    setAttrGroups: React.Dispatch<React.SetStateAction<string>>;
    attrEmail: string;
    setAttrEmail: React.Dispatch<React.SetStateAction<string>>;
    attrSiteAdmin: string;
    setAttrSiteAdmin: React.Dispatch<React.SetStateAction<string>>;
    siteAdminRole: string;
    setSiteAdminRole: React.Dispatch<React.SetStateAction<string>>;
    timeout: number;
    setTimeout: React.Dispatch<React.SetStateAction<number>>;
    acsUrl: string;
    metadataUrl: string;
    handleSave: (event: React.SyntheticEvent) => Promise<void>;
  }>;
  oidc: Readonly<{
    loading: boolean;
    saving: boolean;
    error: string | null;
    enabled: boolean;
    setEnabled: React.Dispatch<React.SetStateAction<boolean>>;
    linkByEmail: boolean;
    setLinkByEmail: React.Dispatch<React.SetStateAction<boolean>>;
    issuer: string;
    setIssuer: React.Dispatch<React.SetStateAction<string>>;
    clientId: string;
    setClientId: React.Dispatch<React.SetStateAction<string>>;
    clientSecret: string;
    setClientSecret: React.Dispatch<React.SetStateAction<string>>;
    clientSecretSet: boolean;
    scopes: string;
    setScopes: React.Dispatch<React.SetStateAction<string>>;
    pkceMethod: string;
    setPkceMethod: React.Dispatch<React.SetStateAction<string>>;
    signingAlg: string;
    setSigningAlg: React.Dispatch<React.SetStateAction<string>>;
    handleSave: (event: React.SyntheticEvent) => Promise<void>;
  }>;
  ldap: Readonly<{
    loading: boolean;
    saving: boolean;
    error: string | null;
    enabled: boolean;
    setEnabled: React.Dispatch<React.SetStateAction<boolean>>;
    linkByEmail: boolean;
    setLinkByEmail: React.Dispatch<React.SetStateAction<boolean>>;
    host: string;
    setHost: React.Dispatch<React.SetStateAction<string>>;
    port: number;
    setPort: React.Dispatch<React.SetStateAction<number>>;
    encryption: string;
    setEncryption: React.Dispatch<React.SetStateAction<string>>;
    baseDn: string;
    setBaseDn: React.Dispatch<React.SetStateAction<string>>;
    bindDn: string;
    setBindDn: React.Dispatch<React.SetStateAction<string>>;
    bindPassword: string;
    setBindPassword: React.Dispatch<React.SetStateAction<string>>;
    bindPasswordSet: boolean;
    userFilter: string;
    setUserFilter: React.Dispatch<React.SetStateAction<string>>;
    attrUsername: string;
    setAttrUsername: React.Dispatch<React.SetStateAction<string>>;
    attrEmail: string;
    setAttrEmail: React.Dispatch<React.SetStateAction<string>>;
    attrDisplayName: string;
    setAttrDisplayName: React.Dispatch<React.SetStateAction<string>>;
    handleSave: (event: React.SyntheticEvent) => Promise<void>;
  }>;
}>;

function TextSetting({
  id,
  label,
  name = id,
  value,
  setValue,
  hint,
  ...input
}: Readonly<{
  id: string;
  label: string;
  name?: string;
  value: string;
  setValue: (value: string) => void;
  hint?: React.ReactNode;
  placeholder?: string;
  type?: "password" | "text";
  autoComplete?: string;
  "aria-label"?: string;
}>): React.JSX.Element {
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id} className="leading-snug">
        {label}
      </Label>
      <Input
        id={id}
        name={name}
        value={value}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={hint == null ? undefined : `${id}-hint`}
        onChange={(event): void => {
          setValue(event.currentTarget.value);
        }}
        {...input}
      />
      {hint != null && (
        <p id={`${id}-hint`} className="text-xs leading-relaxed text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}

function SignInOption({
  id,
  label,
  checked,
  onChange,
}: Readonly<{
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}>): React.JSX.Element {
  return (
    <label className="flex min-h-9 cursor-pointer items-center gap-2.5 text-sm font-medium">
      <input
        id={id}
        name={id}
        type="checkbox"
        checked={checked}
        onChange={(event): void => {
          onChange(event.currentTarget.checked);
        }}
        className="size-4 shrink-0 rounded accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      />
      {label}
    </label>
  );
}

type ProviderSettings = AuthAdminProps["saml" | "oidc" | "ldap"];

function providerStatus(settings: ProviderSettings, persisted: boolean | null): React.ReactNode {
  if (settings.loading) return "Loading…";
  if (persisted === null) return "Unavailable";
  if (settings.saving) return "Saving…";
  if (settings.error !== null) return <span className="text-destructive">Save failed</span>;
  if (persisted !== settings.enabled) return <span className="text-warning-text">Unsaved</span>;
  return persisted ? <span className="text-success-text">Enabled</span> : "Disabled";
}

function SettingsUnavailable({ error }: Readonly<{ error: string | null }>): React.JSX.Element {
  return (
    <Callout role="alert" tone="danger" title="Refresh the page to load these settings before editing.">
      {error}
    </Callout>
  );
}

function ProviderPanel({
  id,
  title,
  persisted,
  settings,
  saveLabel,
  disabled = false,
  children,
  afterForm,
}: Readonly<{
  id: string;
  title: string;
  persisted: boolean | null;
  settings: ProviderSettings;
  saveLabel: string;
  disabled?: boolean;
  children: React.ReactNode;
  afterForm?: React.ReactNode;
}>): React.JSX.Element {
  const { loading, saving, enabled, setEnabled, error, handleSave } = settings;
  // Keep fields mounted after the first visit so closing a panel preserves drafts,
  // including certificate edits. A disabled SAML integration needs no initial request.
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? (persisted === true || error !== null);
  const labelId = `${id}-label`;
  return (
    <Disclosure
      label={<span id={labelId}>{title}</span>}
      labelledById={labelId}
      className="rounded-xl"
      summaryClassName="px-5 py-4 text-base font-semibold"
      bodyClassName="@container px-4 py-5 sm:px-5"
      meta={<span className="text-xs font-medium text-muted-foreground">{providerStatus(settings, persisted)}</span>}
      open={open}
      onToggle={setUserOpen}
    >
      {(open || userOpen !== null) && (
        <>
          {loading ? (
            <p role="status" className="text-muted-foreground">
              Loading settings…
            </p>
          ) : persisted === null ? (
            <SettingsUnavailable error={error} />
          ) : (
            <form onSubmit={handleSave} aria-labelledby={labelId}>
              <fieldset disabled={saving} className="min-w-0 space-y-5">
                {children}
                {error !== null && (
                  <Callout role="alert" tone="danger">
                    {error}
                  </Callout>
                )}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
                  <SignInOption
                    id={`${id}-enabled`}
                    label={`Enable ${title}`}
                    checked={enabled}
                    onChange={setEnabled}
                  />
                  <Button type="submit" disabled={saving || disabled}>
                    {saving ? "Saving…" : saveLabel}
                  </Button>
                </div>
              </fieldset>
            </form>
          )}
          {persisted !== null && afterForm}
        </>
      )}
    </Disclosure>
  );
}

function GeneralAuthSection({
  settings,
  providersLoading,
}: Readonly<{ settings: AuthAdminProps["general"]; providersLoading: boolean }>): React.JSX.Element {
  const unknownProvider =
    settings.persistedSamlEnabled === null ||
    settings.persistedOidcEnabled === null ||
    settings.persistedLdapEnabled === null;
  return (
    <SettingsSection
      title="Local authentication"
      description="Manage password sign-in and registration for everyone on this instance."
    >
      {settings.loading ? (
        <p role="status" className="text-muted-foreground">
          Loading sign-in settings…
        </p>
      ) : settings.persistedLocalAuthEnabled === null ? (
        <SettingsUnavailable error={settings.error} />
      ) : (
        <form onSubmit={settings.handleSave}>
          <fieldset disabled={settings.saving} className="min-w-0 space-y-5">
            <div>
              <SignInOption
                id="local-auth-enabled"
                label="Allow local password authentication"
                checked={settings.localAuthEnabled}
                onChange={settings.setLocalAuthEnabled}
              />
              {!settings.localAuthEnabled && (
                <p className="text-xs leading-relaxed text-warning-text">
                  Only accounts with a configured identity provider can sign in while local passwords are disabled.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="local-signup-enabled">New account registration</Label>
              <Select
                id="local-signup-enabled"
                name="local-signup-enabled"
                value={settings.localSignup}
                aria-describedby="registration-help"
                onValueChange={(value: string): void => {
                  if (isLocalSignupMode(value)) settings.setLocalSignup(value);
                }}
              >
                <option value="environment">Use deployment setting</option>
                <option value="disabled">Disable self-registration</option>
                <option value="enabled">Allow anyone to register</option>
              </Select>
              <p id="registration-help" className="text-xs leading-relaxed text-muted-foreground">
                {settings.localSignup === "environment" && (
                  <>
                    Uses <code className="break-all">TERRENCE_ENABLE_LOCAL_SIGNUP</code> on the server.{" "}
                  </>
                )}
                New accounts still need access to an organization.
              </p>
            </div>
            <TextSetting
              id="trusted-client-ip-headers"
              label="Trusted client-IP headers"
              value={settings.trustedClientIpHeaders}
              setValue={settings.setTrustedClientIpHeaders}
              placeholder="CF-Connecting-IP, X-Forwarded-For"
              hint="Leave blank to use the direct connection. List only headers your trusted proxy overwrites, in priority order."
            />
            {settings.error !== null && (
              <Callout role="alert" tone="danger">
                {settings.error}
              </Callout>
            )}
            {unknownProvider && !providersLoading && (
              <p className="text-sm text-warning-text">
                Refresh to load all identity providers before saving local sign-in settings.
              </p>
            )}
            <div className="flex justify-end">
              <Button type="submit" disabled={settings.saving || unknownProvider}>
                {settings.saving ? "Saving…" : "Save sign-in settings"}
              </Button>
            </div>
          </fieldset>
        </form>
      )}
    </SettingsSection>
  );
}

function ServiceEndpoint({ label, url }: Readonly<{ label: string; url: string }>): React.JSX.Element {
  async function copy(): Promise<void> {
    const copied = await copyTextToClipboard(url);
    toast.add(
      copied
        ? { type: "success", title: `${label} copied` }
        : { type: "error", title: "Select the URL and copy it manually." },
    );
  }
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium">{label}</dt>
      <dd className="flex items-center justify-between gap-2">
        <span className="select-all break-all font-mono text-xs text-muted-foreground">
          {url !== "" ? url : "Unavailable"}
        </span>
        {url !== "" && (
          <Button size="icon" variant="ghost" aria-label={`Copy ${label}`} onClick={copy}>
            <Copy aria-hidden="true" />
          </Button>
        )}
      </dd>
    </div>
  );
}

function SamlAuthSection({
  saml,
  persisted,
}: Readonly<{ saml: AuthAdminProps["saml"]; persisted: boolean | null }>): React.JSX.Element {
  const [certificatesSaving, setCertificatesSaving] = useState(false);
  return (
    <ProviderPanel
      id="saml"
      title="SAML SSO"
      settings={saml}
      persisted={persisted}
      saveLabel="Save SAML settings"
      disabled={certificatesSaving}
      afterForm={
        <SamlCertificates
          refreshKey={saml.saving || saml.loading}
          onBusyChange={setCertificatesSaving}
          onLegacyPrimaryRemoved={(): void => {
            saml.setIdpCert("");
          }}
        />
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Register these URLs with your identity provider, then enter its sign-in details below.
        </p>
        <dl className="grid gap-4 rounded-lg bg-muted/60 p-3 @2xl:grid-cols-2">
          <ServiceEndpoint label="ACS consumer URL" url={saml.acsUrl} />
          <ServiceEndpoint label="Metadata URL" url={saml.metadataUrl} />
        </dl>
      </div>
      <div className="grid gap-4 @xl:grid-cols-2">
        <TextSetting
          id="saml-sso-url"
          label="SSO endpoint URL"
          placeholder="https://idp.example.com/sso"
          value={saml.ssoUrl}
          setValue={saml.setSsoUrl}
        />
        <TextSetting
          id="saml-slo-url"
          label="SLO endpoint URL (optional)"
          placeholder="https://idp.example.com/slo"
          value={saml.sloUrl}
          setValue={saml.setSloUrl}
        />
        <TextSetting
          id="saml-idp-entity-id"
          label="IdP entity ID"
          placeholder="https://idp.example.com/metadata"
          value={saml.idpEntityId}
          setValue={saml.setIdpEntityId}
        />
        <div className="space-y-2">
          <Label htmlFor="saml-timeout" className="leading-snug">
            SSO API token session timeout (seconds)
          </Label>
          <Input
            id="saml-timeout"
            name="saml-session-timeout"
            inputMode="numeric"
            type="number"
            min={0}
            value={saml.timeout}
            onChange={(event): void => {
              saml.setTimeout(Number(event.currentTarget.value));
            }}
          />
        </div>
      </div>
      <div className="space-y-2">
        <Label htmlFor="saml-idp-cert">IdP certificate (PEM)</Label>
        <Textarea
          id="saml-idp-cert"
          name="saml-idp-certificate"
          autoComplete="off"
          spellCheck={false}
          rows={4}
          placeholder="Paste the primary IdP certificate"
          value={saml.idpCert}
          onChange={(event): void => {
            saml.setIdpCert(event.currentTarget.value);
          }}
          aria-describedby="saml-idp-cert-help"
          className="font-mono sm:text-xs"
        />
        <p id="saml-idp-cert-help" className="text-xs text-muted-foreground">
          To rotate certificates, add a second certificate under Trusted IdP certificates below.
        </p>
      </div>
      <fieldset className="min-w-0">
        <legend className="mb-3 font-semibold">Attribute mappings</legend>
        <div className="grid gap-4 @xl:grid-cols-2 @4xl:grid-cols-3">
          <TextSetting
            id="saml-attr-username"
            name="saml-username-attribute"
            label="Username attribute"
            value={saml.attrUsername}
            setValue={saml.setAttrUsername}
          />
          <TextSetting
            id="saml-attr-groups"
            name="saml-groups-attribute"
            label="Groups attribute"
            value={saml.attrGroups}
            setValue={saml.setAttrGroups}
          />
          <TextSetting
            id="saml-attr-email"
            name="saml-email-attribute"
            label="Email attribute"
            aria-label="SAML email attribute"
            value={saml.attrEmail}
            setValue={saml.setAttrEmail}
          />
          <TextSetting
            id="saml-attr-site-admin"
            name="saml-site-admin-attribute"
            label="Site admin attribute"
            value={saml.attrSiteAdmin}
            setValue={saml.setAttrSiteAdmin}
          />
          <TextSetting
            id="saml-site-admin-role"
            label="Site admin role value"
            value={saml.siteAdminRole}
            setValue={saml.setSiteAdminRole}
          />
        </div>
      </fieldset>
      <div className="space-y-1">
        <SignInOption
          id="saml-link-by-email"
          label="Link verified email addresses to existing accounts"
          checked={saml.linkByEmail}
          onChange={saml.setLinkByEmail}
        />
        <SignInOption id="saml-debug" label="Enable SAML debug mode" checked={saml.debug} onChange={saml.setDebug} />
      </div>
    </ProviderPanel>
  );
}

function OidcAuthSection({
  oidc,
  persisted,
}: Readonly<{ oidc: AuthAdminProps["oidc"]; persisted: boolean | null }>): React.JSX.Element {
  const noClient = oidc.clientId.trim() === "";
  const newSecret = oidc.clientSecret.trim() !== "";
  return (
    <ProviderPanel
      id="oidc"
      title="OpenID Connect"
      settings={oidc}
      persisted={persisted}
      saveLabel="Save OIDC settings"
      disabled={noClient && newSecret}
    >
      <div className="grid gap-4 @xl:grid-cols-2">
        <TextSetting
          id="oidc-issuer"
          label="Issuer URL"
          placeholder="https://accounts.example.com"
          value={oidc.issuer}
          setValue={oidc.setIssuer}
        />
        <TextSetting id="oidc-scopes" label="Scopes" value={oidc.scopes} setValue={oidc.setScopes} />
        <TextSetting id="oidc-client-id" label="Client ID" value={oidc.clientId} setValue={oidc.setClientId} />
        <TextSetting
          id="oidc-client-secret"
          label="Client secret"
          type="password"
          autoComplete="new-password"
          value={oidc.clientSecret}
          setValue={oidc.setClientSecret}
          hint={
            noClient && newSecret ? (
              <span role="alert" className="text-destructive">
                Enter a client ID to save this secret.
              </span>
            ) : oidc.clientSecretSet && noClient ? (
              <span role="status" className="text-warning-text">
                Saving without a client ID removes the stored secret.
              </span>
            ) : oidc.clientSecretSet ? (
              "Leave blank to keep the stored secret."
            ) : null
          }
        />
        <TextSetting
          id="oidc-pkce-method"
          label="PKCE method"
          placeholder="S256"
          value={oidc.pkceMethod}
          setValue={oidc.setPkceMethod}
        />
        <div className="min-w-0 space-y-2">
          <Label htmlFor="oidc-signing-alg" className="leading-snug">
            ID token signing algorithm
          </Label>
          <Select
            id="oidc-signing-alg"
            name="oidc-signing-algorithm"
            value={oidc.signingAlg}
            onValueChange={oidc.setSigningAlg}
          >
            <option value="">Provider default (asymmetric)</option>
            {[
              "RS256",
              "RS384",
              "RS512",
              "ES256",
              "ES384",
              "ES512",
              "PS256",
              "PS384",
              "PS512",
              "HS256",
              "HS384",
              "HS512",
            ].map(
              (algorithm): React.JSX.Element => (
                <option key={algorithm} value={algorithm}>
                  {algorithm}
                </option>
              ),
            )}
          </Select>
        </div>
      </div>
      <SignInOption
        id="oidc-link-by-email"
        label="Link verified email addresses to existing accounts"
        checked={oidc.linkByEmail}
        onChange={oidc.setLinkByEmail}
      />
    </ProviderPanel>
  );
}

function LdapAuthSection({
  ldap,
  persisted,
}: Readonly<{ ldap: AuthAdminProps["ldap"]; persisted: boolean | null }>): React.JSX.Element {
  const noBind = ldap.bindDn.trim() === "";
  const newPassword = ldap.bindPassword !== "";
  return (
    <ProviderPanel
      id="ldap"
      title="LDAP"
      settings={ldap}
      persisted={persisted}
      saveLabel="Save LDAP settings"
      disabled={noBind && newPassword}
    >
      <p className="text-sm text-muted-foreground">
        Terrence tries the directory first, then local passwords if enabled. A matching local username can prevent a new
        directory account from being created.
      </p>
      <div className="grid gap-4 @xl:grid-cols-4 @xl:[&>div:first-child]:col-span-2">
        <TextSetting
          id="ldap-host"
          label="Host"
          aria-label="LDAP host"
          placeholder="ldap.example.com"
          value={ldap.host}
          setValue={ldap.setHost}
        />
        <div className="space-y-2">
          <Label htmlFor="ldap-port" className="leading-snug">
            Port
          </Label>
          <Input
            id="ldap-port"
            name="ldap-port"
            inputMode="numeric"
            type="number"
            min={1}
            max={65535}
            value={ldap.port}
            onChange={(event): void => {
              ldap.setPort(Number(event.currentTarget.value));
            }}
            aria-label="LDAP port"
          />
        </div>
        <div className="min-w-0 space-y-2">
          <Label htmlFor="ldap-encryption" className="leading-snug">
            Encryption
          </Label>
          <Select
            id="ldap-encryption"
            name="ldap-encryption"
            value={ldap.encryption}
            onValueChange={ldap.setEncryption}
            aria-label="LDAP encryption"
          >
            <option value="plain">Plain LDAP</option>
            <option value="starttls">StartTLS</option>
            <option value="ldaps">LDAPS</option>
          </Select>
        </div>
      </div>
      {ldap.encryption === "plain" && (
        <Callout tone="warning" role="status" title="Plain LDAP sends passwords without encryption">
          Choose StartTLS or LDAPS to protect the bind password and user passwords.
        </Callout>
      )}
      <div className="grid gap-4 @xl:grid-cols-2">
        <TextSetting
          id="ldap-base-dn"
          label="Base DN"
          aria-label="LDAP base DN"
          placeholder="dc=example,dc=com"
          value={ldap.baseDn}
          setValue={ldap.setBaseDn}
        />
        <TextSetting
          id="ldap-user-filter"
          label="User filter"
          aria-label="LDAP user filter"
          value={ldap.userFilter}
          setValue={ldap.setUserFilter}
          hint={
            <>
              Include <code>{"{{username}}"}</code> in the search filter.
            </>
          }
        />
        <TextSetting
          id="ldap-bind-dn"
          label="Bind DN (optional service account)"
          aria-label="LDAP bind DN"
          placeholder="cn=service,dc=example,dc=com"
          value={ldap.bindDn}
          setValue={ldap.setBindDn}
        />
        <TextSetting
          id="ldap-bind-password"
          label="Bind password"
          aria-label="LDAP bind password"
          type="password"
          autoComplete="new-password"
          value={ldap.bindPassword}
          setValue={ldap.setBindPassword}
          hint={
            noBind && newPassword ? (
              <span role="alert" className="text-destructive">
                Enter a bind DN to save this password.
              </span>
            ) : ldap.bindPasswordSet && noBind ? (
              <span role="status" className="text-warning-text">
                Saving without a bind DN removes the stored password.
              </span>
            ) : ldap.bindPasswordSet ? (
              "Leave blank to keep the stored password."
            ) : null
          }
        />
      </div>
      <fieldset className="min-w-0">
        <legend className="mb-3 font-semibold">User mapping</legend>
        <div className="grid gap-4 @xl:grid-cols-3">
          <TextSetting
            id="ldap-attr-username"
            name="ldap-username-attribute"
            label="Username attribute"
            aria-label="LDAP username attribute"
            value={ldap.attrUsername}
            setValue={ldap.setAttrUsername}
          />
          <TextSetting
            id="ldap-attr-email"
            name="ldap-email-attribute"
            label="Email attribute"
            aria-label="LDAP email attribute"
            value={ldap.attrEmail}
            setValue={ldap.setAttrEmail}
          />
          <TextSetting
            id="ldap-attr-display-name"
            name="ldap-display-name-attribute"
            label="Display name attribute"
            aria-label="LDAP display name attribute"
            value={ldap.attrDisplayName}
            setValue={ldap.setAttrDisplayName}
          />
        </div>
      </fieldset>
      <SignInOption
        id="ldap-link-by-email"
        label="Link directory email addresses to existing accounts"
        checked={ldap.linkByEmail}
        onChange={ldap.setLinkByEmail}
      />
    </ProviderPanel>
  );
}

export function AuthAdmin({ general, saml, oidc, ldap }: AuthAdminProps): React.JSX.Element {
  return (
    <>
      <GeneralAuthSection settings={general} providersLoading={saml.loading || oidc.loading || ldap.loading} />
      <section className="space-y-3 text-sm" aria-labelledby="identity-provider-heading">
        <h2 id="identity-provider-heading" className="text-base font-semibold">
          Identity providers
        </h2>
        <SamlAuthSection saml={saml} persisted={general.persistedSamlEnabled} />
        <OidcAuthSection oidc={oidc} persisted={general.persistedOidcEnabled} />
        <LdapAuthSection ldap={ldap} persisted={general.persistedLdapEnabled} />
      </section>
    </>
  );
}
