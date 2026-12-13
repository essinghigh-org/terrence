import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { SiteBanner, SiteHelp, SiteFooter } from "../SitePresentation";
import { StrataLandscape, TerrenceLogo } from "./Terrence";

export function AuthLayout({
  children,
  mode = "signin",
}: Readonly<{
  children: ReactNode;
  mode?: "signin" | "signup";
}>): React.JSX.Element {
  return (
    <div className="flex min-h-svh flex-col bg-card">
      <SiteBanner />
      <main className="login-page">
        <section className="login-story" aria-label="Welcome to Terrence">
          <Link to="/" className="login-brand" aria-label="Terrence home">
            <TerrenceLogo />
          </Link>
          <div className="login-scene">
            <StrataLandscape />
            <h2 className="strata-heading">A home for your infrastructure</h2>
            <p>Run OpenTofu and Terraform on your own hardware. Review plans and keep state in one place.</p>
          </div>
        </section>
        <section className="login-form-panel" aria-label={mode === "signup" ? "Create account" : "Sign in"}>
          <Link to="/" aria-label="Terrence home" className="login-mobile-brand">
            <TerrenceLogo />
          </Link>
          {children}
          <SiteHelp mode={mode} textOnly />
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
