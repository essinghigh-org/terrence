import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { SiteBanner, SiteHelp, SiteFooter } from "../SitePresentation";
import { Terrence, TerrenceLogo } from "./Terrence";

/** Layered foothills, a tiny homelab and its fibre link. */
function Valley(): React.JSX.Element {
  return (
    <svg className="login-valley" viewBox="0 0 720 208" fill="none" aria-hidden="true" focusable="false">
      <path
        fill="#cadaff"
        d="M0 104Q60 68 91 70C132 72 118 40 160 52S226 95 257 94S342 29 380 45S462 96 496 83S550 34 573 37S630 80 659 69L720 43V208H0Z"
      />
      <path
        fill="#adc8fb"
        d="M0 57C72 39 112 140 210 107S347 111 389 119C471 134 468 86 530 87S608 105 654 87L720 69V208H0Z"
      />
      <path fill="#80a9ef" d="M0 132Q112 81 280 139C392 176 439 123 552 112Q606 108 720 122V208H0Z" />
      <g stroke="#345881" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round">
        <path d="M504 112V81L529 61L554 81V112Z" fill="#fff7e1" />
        <path d="M554 81H608V113H554Z" fill="#ffbd86" />
        <path d="M529 61H580L608 81H554Z" fill="#5073ad" />
        <path d="M498 85L529 60L555 81H612" />
        <path d="M527 61V45Q532 46 534 43M520 42Q525 49 534 43" />
        <path d="M518 112V88H541V112" fill="#416394" />
        <path d="M574 93H589V103H574Z" fill="#ffecb4" />
        <path d="M522 94h9m-9 6h9m-9 6h9" stroke="#bfdbfe" strokeWidth="2" />
        <path d="M535 94h.4m-.4 6h.4m-.4 6h.4" stroke="#fddd88" />
        <path d="M516 33q9 -10 19 -2m-14 6q5 -5 10 -2" stroke="#5178b9" />
      </g>
      <path fill="#5987da" d="M0 98C95 89 107 123 254 158C358 183 454 103 553 110Q632 120 720 84V208H0Z" />
      <path
        d="M525 111C514 117 508 111 463 121C418 131 525 129 480 144S288 138 245 208H316C363 169 470 176 506 148S440 133 471 123Q485 119 533 111Z"
        fill="#aecbff"
      />
      <path fill="#335fae" d="M0 150Q105 128 301 208H0ZM720 125Q625 133 475 208H720Z" />
      <path fill="#244982" d="M0 181Q55 169 203 208H0ZM720 162Q644 199 554 208H720Z" />
      <g fill="#345d9e">
        <path d="M98 126l12-37 11 37Zm21 5 9-28 10 28Zm316 1 7-20 6 20Zm164-17 10-30 10 30Zm-12 1 7-20 6 20Z" />
      </g>
      <path fill="#244982" d="M42 163l18-60 18 60Zm35 4 11-37 11 37Zm547-4 16-47 16 47Zm32 1 19-73 19 73Z" />
    </svg>
  );
}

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
            <TerrenceLogo wordmark />
          </Link>
          <div className="login-scene">
            <Terrence pose="ecosystem" animated className="login-mascot" />
            <h2>A home for your infrastructure</h2>
            <p>Run OpenTofu and Terraform on your own hardware. Review plans and keep state in one place.</p>
          </div>
          <Valley />
        </section>
        <section className="login-form-panel" aria-label={mode === "signup" ? "Create account" : "Sign in"}>
          <Link to="/" aria-label="Terrence home" className="login-mobile-brand">
            <TerrenceLogo wordmark />
          </Link>
          {children}
          <SiteHelp mode={mode} textOnly />
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
