import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { toast } from "@/components/ui/toast";
import { fetchApi } from "@/lib/api";
import { isNumber, isString } from "@/lib/type-guards";
import type { JsonObject } from "@/lib/json";
import { AuthAdmin, type LocalSignupMode } from "./auth";
import { attrString, attrBoolean, type DataItem } from "./types";

async function saveAuthSettings(
  options: Readonly<{
    setSaving: (saving: boolean) => void;
    setError: (error: string | null) => void;
    save: () => Promise<void>;
    reload: () => void;
    successTitle: string;
    fallbackError: string;
  }>,
): Promise<void> {
  options.setSaving(true);
  options.setError(null);
  try {
    await options.save();
    options.reload();
    toast.add({ title: options.successTitle, type: "success" });
  } catch (err: unknown) {
    options.setError(err instanceof Error ? err.message : options.fallbackError);
  } finally {
    options.setSaving(false);
  }
}

function isLastAuthMethodStanding(
  enabled: boolean,
  persistedLocalAuthEnabled: boolean | null,
  persistedSamlEnabled: boolean | null,
  persistedOidcEnabled: boolean | null,
): boolean {
  return (
    !enabled && persistedLocalAuthEnabled === false && persistedSamlEnabled === false && persistedOidcEnabled === false
  );
}

function validateLdapForm(
  enabled: boolean,
  host: string,
  baseDn: string,
  port: number,
  userFilter: string,
  bindDn: string,
  bindPassword: string,
  bindPasswordSet: boolean,
  persistedLocalAuthEnabled: boolean | null,
  persistedSamlEnabled: boolean | null,
  persistedOidcEnabled: boolean | null,
): string | null {
  // Client-side mirror of the API validation so the admin sees the error
  // before submitting an unusable configuration.
  if (enabled && (host.trim() === "" || baseDn.trim() === "")) {
    return "Host and Base DN are required when LDAP is enabled.";
  }
  // The port must be usable whenever the form is saved, even while LDAP is
  // disabled: a dormant misconfiguration breaks the next enable.
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return "Port must be between 1 and 65535.";
  }
  if (enabled && !userFilter.includes("{{username}}")) {
    return "User filter must contain the {{username}} placeholder.";
  }
  if (bindDn.trim() !== "" && bindPassword === "" && !bindPasswordSet) {
    return "A bind password is required when a bind DN is set.";
  }
  // Never allow the last authentication method to be switched off.
  if (isLastAuthMethodStanding(enabled, persistedLocalAuthEnabled, persistedSamlEnabled, persistedOidcEnabled)) {
    return "At least one authentication method must remain enabled.";
  }
  return null;
}

function WorkloadIdentityKeys(): React.JSX.Element {
  const [workloadIdentityKeys, setWorkloadIdentityKeys] = useState<DataItem[]>([]);
  const [workloadIdentityError, setWorkloadIdentityError] = useState<string | null>(null);
  const [workloadIdentityAction, setWorkloadIdentityAction] = useState<"rotate" | "trim" | null>(null);
  const loadWorkloadIdentityKeys = async (): Promise<void> => {
    setWorkloadIdentityError(null);
    try {
      const response = (await fetchApi("/api/v2/admin/oidc-settings/workload-identity-keys")) as { data?: DataItem[] };
      setWorkloadIdentityKeys(response.data ?? []);
    } catch (err: unknown) {
      setWorkloadIdentityError(err instanceof Error ? err.message : "Failed to load workload identity keys");
    }
  };
  const runWorkloadIdentityAction = async (action: "rotate" | "trim"): Promise<void> => {
    setWorkloadIdentityAction(action);
    setWorkloadIdentityError(null);
    try {
      await fetchApi(`/api/v2/admin/oidc-settings/actions/${action}-key`, { method: "POST" });
      await loadWorkloadIdentityKeys();
      toast.add({
        title: action === "rotate" ? "Workload identity key rotated" : "Retired workload identity keys trimmed",
        type: "success",
      });
    } catch (err: unknown) {
      setWorkloadIdentityError(err instanceof Error ? err.message : "Failed to update workload identity keys");
    } finally {
      setWorkloadIdentityAction(null);
    }
  };

  const [pending, setPending] = useState<"rotate" | "trim" | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect((): void => {
    void loadWorkloadIdentityKeys().finally((): void => {
      setLoading(false);
    });
  }, []);
  const trim = pending === "trim";
  const busy = workloadIdentityAction !== null;
  const keys = workloadIdentityKeys;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Workload identity signing keys</h2>
        </CardTitle>
        <CardDescription>
          Providers verify run credentials against <code className="break-all">/.well-known/jwks</code>. Retired keys
          stay available until you trim them.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {workloadIdentityError !== null && (
          <p role="alert" className="text-destructive">
            {workloadIdentityError}
          </p>
        )}
        {loading ? (
          <p role="status">Loading signing keys…</p>
        ) : keys.length === 0 && workloadIdentityError === null ? (
          <p className="text-muted-foreground">No signing keys have been generated yet.</p>
        ) : (
          <dl className="divide-y">
            {keys.map(
              (key): React.JSX.Element => (
                <div key={key.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <dt className="break-all font-mono text-xs">{attrString(key.attributes, "key-id", key.id)}</dt>
                  <dd className="text-muted-foreground">{attrString(key.attributes, "status", "unknown")}</dd>
                </div>
              ),
            )}
          </dl>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy || loading || (workloadIdentityError !== null && keys.length === 0)}
            onClick={(): void => {
              setPending("rotate");
            }}
          >
            Rotate key
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || loading || keys.length === 0}
            onClick={(): void => {
              setPending("trim");
            }}
          >
            Trim retired keys
          </Button>
        </div>
        <ConfirmDialog
          open={pending !== null}
          loading={busy}
          onOpenChange={(open): void => {
            if (!open && !busy) setPending(null);
          }}
          title={trim ? "Trim retired signing keys?" : "Rotate the signing key?"}
          description={
            trim
              ? "Providers may reject credentials signed by retired keys once the public keys are removed. Wait until those credentials have expired."
              : "New run credentials will use the new signing key. Providers that cache public keys may need to refresh them."
          }
          confirmVariant={trim ? "destructive" : "default"}
          confirmText={trim ? "Trim keys" : "Rotate key"}
          onConfirm={async (): Promise<void> => {
            if (pending === null || busy) return;
            await runWorkloadIdentityAction(pending);
            setPending(null);
          }}
        />
      </CardContent>
    </Card>
  );
}

export default function AuthenticationSettings(): React.JSX.Element {
  // Auth config state
  const [samlEnabled, setSamlEnabled] = useState(false);
  const [persistedSamlEnabled, setPersistedSamlEnabled] = useState<boolean | null>(null);
  const [samlLinkByEmail, setSamlLinkByEmail] = useState(false);
  const [samlDebug, setSamlDebug] = useState(false);
  const [samlSsoUrl, setSamlSsoUrl] = useState("");
  const [samlSloUrl, setSamlSloUrl] = useState("");
  const [samlIdpCert, setSamlIdpCert] = useState("");
  const [samlIdpEntityId, setSamlIdpEntityId] = useState("");
  const [samlAttrUsername, setSamlAttrUsername] = useState("Username");
  const [samlAttrEmail, setSamlAttrEmail] = useState("email");
  const [samlAttrGroups, setSamlAttrGroups] = useState("MemberOf");
  const [samlAttrSiteAdmin, setSamlAttrSiteAdmin] = useState("SiteAdmin");
  const [samlSiteAdminRole, setSamlSiteAdminRole] = useState("site-admins");
  const [samlTimeout, setSamlTimeout] = useState(1209600);
  const [samlLoading, setSamlLoading] = useState(true);
  const [samlSaving, setSamlSaving] = useState(false);
  const [samlError, setSamlError] = useState<string | null>(null);
  const [oidcEnabled, setOidcEnabled] = useState(false);
  const [persistedOidcEnabled, setPersistedOidcEnabled] = useState<boolean | null>(null);
  const [oidcLinkByEmail, setOidcLinkByEmail] = useState(false);
  const [oidcIssuer, setOidcIssuer] = useState("");
  const [oidcClientId, setOidcClientId] = useState("");
  const [oidcClientSecret, setOidcClientSecret] = useState("");
  const [oidcClientSecretSet, setOidcClientSecretSet] = useState(false);
  const [oidcScopes, setOidcScopes] = useState("openid profile email");
  const [oidcPkceMethod, setOidcPkceMethod] = useState("");
  const [oidcSigningAlg, setOidcSigningAlg] = useState("");
  const [oidcLoading, setOidcLoading] = useState(true);
  const [oidcSaving, setOidcSaving] = useState(false);
  const [oidcError, setOidcError] = useState<string | null>(null);
  // Local authentication state
  const [persistedLocalAuthEnabled, setPersistedLocalAuthEnabled] = useState<boolean | null>(null);
  const [localAuthEnabled, setLocalAuthEnabled] = useState(true);
  const [localSignup, setLocalSignup] = useState<LocalSignupMode>("environment");
  const [trustedClientIpHeaders, setTrustedClientIpHeaders] = useState("");
  const [generalLoading, setGeneralLoading] = useState(true);
  const [generalSaving, setGeneralSaving] = useState(false);
  const [generalError, setGeneralError] = useState<string | null>(null);
  // LDAP state
  const [ldapEnabled, setLdapEnabled] = useState(false);
  const [persistedLdapEnabled, setPersistedLdapEnabled] = useState<boolean | null>(null);
  const [ldapLinkByEmail, setLdapLinkByEmail] = useState(false);
  const [ldapHost, setLdapHost] = useState("");
  const [ldapPort, setLdapPort] = useState(636);
  const [ldapEncryption, setLdapEncryption] = useState("ldaps");
  const [ldapBindDn, setLdapBindDn] = useState("");
  const [ldapBindPassword, setLdapBindPassword] = useState("");
  // bind-password is write-only; an empty field must not clear a stored value.
  const [ldapBindPasswordSet, setLdapBindPasswordSet] = useState(false);
  const [ldapBaseDn, setLdapBaseDn] = useState("");
  const [ldapUserFilter, setLdapUserFilter] = useState("(uid={{username}})");
  const [ldapAttrUsername, setLdapAttrUsername] = useState("uid");
  const [ldapAttrEmail, setLdapAttrEmail] = useState("mail");
  const [ldapAttrDisplayName, setLdapAttrDisplayName] = useState("cn");
  const [ldapLoading, setLdapLoading] = useState(true);
  const [ldapSaving, setLdapSaving] = useState(false);
  const [ldapError, setLdapError] = useState<string | null>(null);
  // SAML display URLs
  const [samlAcsUrl, setSamlAcsUrl] = useState("");
  const [samlMetadataUrl, setSamlMetadataUrl] = useState("");
  // --- Auth settings helpers ---
  const loadSamlSettings = async (): Promise<void> => {
    setSamlLoading(true);
    setSamlError(null);
    try {
      // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
      const res = (await fetchApi("/api/v2/admin/saml-settings")) as {
        data: { attributes: JsonObject };
      };
      const attrs = res.data.attributes;
      setSamlEnabled(attrBoolean(attrs, "enabled", false));
      setPersistedSamlEnabled(attrBoolean(attrs, "enabled", false));
      setSamlLinkByEmail(attrBoolean(attrs, "link-by-email", false));
      setSamlDebug(attrBoolean(attrs, "debug", false));
      setSamlSsoUrl(attrString(attrs, "sso-endpoint-url", ""));
      setSamlSloUrl(attrString(attrs, "slo-endpoint-url", ""));
      setSamlIdpCert(attrString(attrs, "idp-cert", ""));
      setSamlIdpEntityId(attrString(attrs, "idp-entity-id", ""));
      setSamlAttrUsername(attrString(attrs, "attr-username", "Username"));
      setSamlAttrEmail(attrString(attrs, "attr-email", "email"));
      setSamlAttrGroups(attrString(attrs, "attr-groups", "MemberOf"));
      setSamlAttrSiteAdmin(attrString(attrs, "attr-site-admin", "SiteAdmin"));
      setSamlSiteAdminRole(attrString(attrs, "site-admin-role", "site-admins"));
      setSamlTimeout(
        isNumber(attrs["sso-api-token-session-timeout"]) ? attrs["sso-api-token-session-timeout"] : 1209600,
      );
      setSamlAcsUrl(attrString(attrs, "acs-consumer-url", ""));
      setSamlMetadataUrl(attrString(attrs, "metadata-url", ""));
    } catch (err: unknown) {
      setPersistedSamlEnabled(null);
      setSamlError(err instanceof Error ? err.message : "Failed to load SAML settings");
      // The persisted flag stays null on failure: "unknown" must not look
      // like a disabled provider, and the lockout guards skip validation
      // while any provider state is unknown.
    } finally {
      setSamlLoading(false);
    }
  };
  const loadGeneralSettings = async (): Promise<void> => {
    setGeneralLoading(true);
    setGeneralError(null);
    try {
      // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
      const res = (await fetchApi("/api/v2/admin/general-settings")) as {
        data: { attributes: JsonObject };
      };
      setPersistedLocalAuthEnabled(res.data.attributes["local-auth-enabled"] !== false);
      setLocalAuthEnabled(res.data.attributes["local-auth-enabled"] !== false);
      const signup = res.data.attributes["local-signup-enabled"];
      setLocalSignup(signup === true ? "enabled" : signup === false ? "disabled" : "environment");
      const trusted = res.data.attributes["trusted-client-ip-headers"];
      setTrustedClientIpHeaders(Array.isArray(trusted) ? trusted.filter(isString).join(", ") : "");
    } catch (err: unknown) {
      setPersistedLocalAuthEnabled(null);
      setGeneralError(err instanceof Error ? err.message : "Failed to load general settings");
    } finally {
      setGeneralLoading(false);
    }
  };
  const loadLdapSettings = async (): Promise<void> => {
    setLdapLoading(true);
    setLdapError(null);
    try {
      // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
      const res = (await fetchApi("/api/v2/admin/ldap-settings")) as {
        data: { attributes: JsonObject };
      };
      const attrs = res.data.attributes;
      setLdapEnabled(attrBoolean(attrs, "enabled", false));
      setPersistedLdapEnabled(attrBoolean(attrs, "enabled", false));
      setLdapLinkByEmail(attrBoolean(attrs, "link-by-email", false));
      setLdapHost(attrString(attrs, "host", ""));
      setLdapPort(isNumber(attrs["port"]) ? attrs["port"] : 636);
      setLdapEncryption(attrString(attrs, "encryption", "ldaps"));
      setLdapBindDn(attrString(attrs, "bind-dn", ""));
      setLdapBindPassword("");
      setLdapBindPasswordSet(attrs["bind-password-set"] === true);
      setLdapBaseDn(attrString(attrs, "base-dn", ""));
      setLdapUserFilter(attrString(attrs, "user-filter", "(uid={{username}})"));
      setLdapAttrUsername(attrString(attrs, "attr-username", "uid"));
      setLdapAttrEmail(attrString(attrs, "attr-email", "mail"));
      setLdapAttrDisplayName(attrString(attrs, "attr-display-name", "cn"));
    } catch (err: unknown) {
      setPersistedLdapEnabled(null);
      setLdapError(err instanceof Error ? err.message : "Failed to load LDAP settings");
      // The persisted flag stays null on failure (see loadSamlSettings).
    } finally {
      setLdapLoading(false);
    }
  };
  const handleSaveGeneral = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    if (
      !localAuthEnabled &&
      persistedSamlEnabled === false &&
      persistedOidcEnabled === false &&
      persistedLdapEnabled === false
    ) {
      setGeneralError("At least one authentication method must remain enabled.");
      return;
    }
    await saveAuthSettings({
      setSaving: setGeneralSaving,
      setError: setGeneralError,
      save: async (): Promise<void> => {
        await fetchApi("/api/v2/admin/general-settings", {
          method: "PATCH",
          body: JSON.stringify({
            data: {
              type: "general-settings",
              attributes: {
                "local-auth-enabled": localAuthEnabled,
                "local-signup-enabled": localSignup === "environment" ? null : localSignup === "enabled",
                "trusted-client-ip-headers": trustedClientIpHeaders
                  .split(",")
                  .map((name): string => name.trim())
                  .filter((name): boolean => name !== ""),
              },
            },
          }),
        });
        setPersistedLocalAuthEnabled(localAuthEnabled);
      },
      reload: (): void => {
        void loadGeneralSettings();
      },
      successTitle: "Sign-in settings saved",
      fallbackError: "Failed to save sign-in settings",
    });
  };
  const handleSaveLdap = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    const validationError = validateLdapForm(
      ldapEnabled,
      ldapHost,
      ldapBaseDn,
      ldapPort,
      ldapUserFilter,
      ldapBindDn,
      ldapBindPassword,
      ldapBindPasswordSet,
      persistedLocalAuthEnabled,
      persistedSamlEnabled,
      persistedOidcEnabled,
    );
    if (validationError !== null) {
      setLdapError(validationError);
      return;
    }
    const body = {
      data: {
        type: "ldap-settings",
        attributes: {
          enabled: ldapEnabled,
          "link-by-email": ldapLinkByEmail,
          host: ldapHost.trim() !== "" ? ldapHost.trim() : null,
          port: ldapPort,
          encryption: ldapEncryption,
          "bind-dn": ldapBindDn.trim() !== "" ? ldapBindDn.trim() : null,
          // bind-password is write-only after the initial save. An empty
          // field preserves the stored value; a typed value replaces it.
          // Clearing the bind DN explicitly removes the stored secret.
          ...(ldapBindDn.trim() === ""
            ? { "bind-password": null }
            : ldapBindPassword !== ""
              ? { "bind-password": ldapBindPassword }
              : {}),
          "base-dn": ldapBaseDn.trim() !== "" ? ldapBaseDn.trim() : null,
          "user-filter": ldapUserFilter,
          "attr-username": ldapAttrUsername,
          "attr-email": ldapAttrEmail,
          "attr-display-name": ldapAttrDisplayName,
        },
      },
    };
    await saveAuthSettings({
      setSaving: setLdapSaving,
      setError: setLdapError,
      save: async (): Promise<void> => {
        await fetchApi("/api/v2/admin/ldap-settings", {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        setPersistedLdapEnabled(ldapEnabled);
      },
      reload: (): void => {
        void loadLdapSettings();
      },
      successTitle: "LDAP settings saved",
      fallbackError: "Failed to save LDAP settings",
    });
  };
  const loadOidcSettings = async (): Promise<void> => {
    setOidcLoading(true);
    setOidcError(null);
    try {
      // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
      const res = (await fetchApi("/api/v2/admin/oidc-settings")) as {
        data: { attributes: JsonObject };
      };
      const attrs = res.data.attributes;
      setOidcEnabled(attrBoolean(attrs, "enabled", false));
      setPersistedOidcEnabled(attrBoolean(attrs, "enabled", false));
      setOidcLinkByEmail(attrBoolean(attrs, "link-by-email", false));
      setOidcIssuer(attrString(attrs, "issuer", ""));
      setOidcClientId(attrString(attrs, "client-id", ""));
      setOidcClientSecret("");
      setOidcClientSecretSet(attrs["client-secret-set"] === true);
      setOidcScopes(attrString(attrs, "scopes", "openid profile email"));
      setOidcPkceMethod(attrString(attrs, "pkce-method", ""));
      setOidcSigningAlg(attrString(attrs, "signing-alg", ""));
    } catch (err: unknown) {
      setPersistedOidcEnabled(null);
      setOidcError(err instanceof Error ? err.message : "Failed to load OIDC settings");
      // The persisted flag stays null on failure (see loadSamlSettings).
    } finally {
      setOidcLoading(false);
    }
  };
  const handleSaveSaml = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    // Client-side mirror of the API's lockout guard: never allow the last
    // authentication method to be switched off.
    if (
      !samlEnabled &&
      persistedLocalAuthEnabled === false &&
      persistedOidcEnabled === false &&
      persistedLdapEnabled === false
    ) {
      setSamlError("At least one authentication method must remain enabled.");
      return;
    }
    const body = {
      data: {
        type: "saml-settings",
        attributes: {
          enabled: samlEnabled,
          "link-by-email": samlLinkByEmail,
          debug: samlDebug,
          "sso-endpoint-url": samlSsoUrl.trim() !== "" ? samlSsoUrl.trim() : null,
          "slo-endpoint-url": samlSloUrl.trim() !== "" ? samlSloUrl.trim() : null,
          "idp-cert": samlIdpCert.trim() !== "" ? samlIdpCert : null,
          "idp-entity-id": samlIdpEntityId.trim() !== "" ? samlIdpEntityId.trim() : null,
          "attr-username": samlAttrUsername,
          "attr-email": samlAttrEmail,
          "attr-groups": samlAttrGroups,
          "attr-site-admin": samlAttrSiteAdmin,
          "site-admin-role": samlSiteAdminRole,
          "sso-api-token-session-timeout": samlTimeout,
        },
      },
    };
    await saveAuthSettings({
      setSaving: setSamlSaving,
      setError: setSamlError,
      save: async (): Promise<void> => {
        await fetchApi("/api/v2/admin/saml-settings", {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        setPersistedSamlEnabled(samlEnabled);
      },
      reload: (): void => {
        void loadSamlSettings();
      },
      successTitle: "SAML settings saved",
      fallbackError: "Failed to save SAML settings",
    });
  };
  const handleSaveOidc = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    // Client-side mirror of the API's lockout guard (see handleSaveSaml).
    if (
      !oidcEnabled &&
      persistedLocalAuthEnabled === false &&
      persistedSamlEnabled === false &&
      persistedLdapEnabled === false
    ) {
      setOidcError("At least one authentication method must remain enabled.");
      return;
    }
    const body = {
      data: {
        type: "oidc-settings",
        attributes: {
          enabled: oidcEnabled,
          "link-by-email": oidcLinkByEmail,
          issuer: oidcIssuer.trim() !== "" ? oidcIssuer.trim() : null,
          "client-id": oidcClientId.trim() !== "" ? oidcClientId.trim() : null,
          // An untouched field preserves the stored secret; a typed value
          // replaces it; clearing the client ID removes the secret too.
          ...(oidcClientId.trim() === ""
            ? { "client-secret": null }
            : oidcClientSecret.trim() !== ""
              ? { "client-secret": oidcClientSecret.trim() }
              : {}),
          scopes: oidcScopes,
          "pkce-method": oidcPkceMethod.trim() !== "" ? oidcPkceMethod.trim() : null,
          "signing-alg": oidcSigningAlg.trim() !== "" ? oidcSigningAlg.trim() : null,
        },
      },
    };
    await saveAuthSettings({
      setSaving: setOidcSaving,
      setError: setOidcError,
      save: async (): Promise<void> => {
        await fetchApi("/api/v2/admin/oidc-settings", {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        setPersistedOidcEnabled(oidcEnabled);
      },
      reload: (): void => {
        void loadOidcSettings();
      },
      successTitle: "OIDC settings saved",
      fallbackError: "Failed to save OIDC settings",
    });
  };

  useEffect((): void => {
    void loadGeneralSettings();
    void loadLdapSettings();
    void loadSamlSettings();
    void loadOidcSettings();
  }, []);

  return (
    <>
      <AuthAdmin
        general={{
          loading: generalLoading,
          saving: generalSaving,
          error: generalError,
          localAuthEnabled,
          persistedLocalAuthEnabled,
          localSignup,
          setLocalSignup,
          setLocalAuthEnabled,
          trustedClientIpHeaders,
          setTrustedClientIpHeaders,
          persistedSamlEnabled,
          persistedOidcEnabled,
          persistedLdapEnabled,
          handleSave: handleSaveGeneral,
        }}
        saml={{
          loading: samlLoading,
          saving: samlSaving,
          error: samlError,
          enabled: samlEnabled,
          setEnabled: setSamlEnabled,
          debug: samlDebug,
          setDebug: setSamlDebug,
          linkByEmail: samlLinkByEmail,
          setLinkByEmail: setSamlLinkByEmail,
          ssoUrl: samlSsoUrl,
          setSsoUrl: setSamlSsoUrl,
          idpEntityId: samlIdpEntityId,
          setIdpEntityId: setSamlIdpEntityId,
          sloUrl: samlSloUrl,
          setSloUrl: setSamlSloUrl,
          idpCert: samlIdpCert,
          setIdpCert: setSamlIdpCert,
          attrUsername: samlAttrUsername,
          setAttrUsername: setSamlAttrUsername,
          attrGroups: samlAttrGroups,
          setAttrGroups: setSamlAttrGroups,
          attrEmail: samlAttrEmail,
          setAttrEmail: setSamlAttrEmail,
          attrSiteAdmin: samlAttrSiteAdmin,
          setAttrSiteAdmin: setSamlAttrSiteAdmin,
          siteAdminRole: samlSiteAdminRole,
          setSiteAdminRole: setSamlSiteAdminRole,
          timeout: samlTimeout,
          setTimeout: setSamlTimeout,
          acsUrl: samlAcsUrl,
          metadataUrl: samlMetadataUrl,
          handleSave: handleSaveSaml,
        }}
        oidc={{
          loading: oidcLoading,
          saving: oidcSaving,
          error: oidcError,
          enabled: oidcEnabled,
          setEnabled: setOidcEnabled,
          linkByEmail: oidcLinkByEmail,
          setLinkByEmail: setOidcLinkByEmail,
          issuer: oidcIssuer,
          setIssuer: setOidcIssuer,
          clientId: oidcClientId,
          setClientId: setOidcClientId,
          clientSecret: oidcClientSecret,
          setClientSecret: setOidcClientSecret,
          clientSecretSet: oidcClientSecretSet,
          scopes: oidcScopes,
          setScopes: setOidcScopes,
          pkceMethod: oidcPkceMethod,
          setPkceMethod: setOidcPkceMethod,
          signingAlg: oidcSigningAlg,
          setSigningAlg: setOidcSigningAlg,
          handleSave: handleSaveOidc,
        }}
        ldap={{
          loading: ldapLoading,
          saving: ldapSaving,
          error: ldapError,
          enabled: ldapEnabled,
          setEnabled: setLdapEnabled,
          linkByEmail: ldapLinkByEmail,
          setLinkByEmail: setLdapLinkByEmail,
          host: ldapHost,
          setHost: setLdapHost,
          port: ldapPort,
          setPort: setLdapPort,
          encryption: ldapEncryption,
          setEncryption: setLdapEncryption,
          baseDn: ldapBaseDn,
          setBaseDn: setLdapBaseDn,
          bindDn: ldapBindDn,
          setBindDn: setLdapBindDn,
          bindPassword: ldapBindPassword,
          setBindPassword: setLdapBindPassword,
          bindPasswordSet: ldapBindPasswordSet,
          userFilter: ldapUserFilter,
          setUserFilter: setLdapUserFilter,
          attrUsername: ldapAttrUsername,
          setAttrUsername: setLdapAttrUsername,
          attrEmail: ldapAttrEmail,
          setAttrEmail: setLdapAttrEmail,
          attrDisplayName: ldapAttrDisplayName,
          setAttrDisplayName: setLdapAttrDisplayName,
          handleSave: handleSaveLdap,
        }}
      />
      <WorkloadIdentityKeys />
    </>
  );
}
