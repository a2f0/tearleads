import { TearleadsFrame, TearleadsLogo } from "@tearleads/ui";
import type { PropsWithChildren, ReactNode } from "react";
import { legalDetails } from "../legal";
import { FOOTER_NAV_ID } from "./SiteNav";

interface SiteFrameProps {
  readonly appUrl: string;
  // The primary nav and the theme switch, each supplied by the layout as its
  // own hydrated island (Astro slot="nav" and slot="themeSwitch"), so only they
  // ship client JS and the frame (header, footer, and slotted page content)
  // stays fully static.
  readonly nav?: ReactNode;
  readonly themeSwitch?: ReactNode;
}

interface FooterLink {
  readonly href: string;
  readonly label: string;
}

interface FooterGroup {
  readonly heading: string;
  readonly links: readonly FooterLink[];
}

function footerGroups(appUrl: string): readonly FooterGroup[] {
  return [
    {
      heading: "Product",
      links: [
        { href: "/features/", label: "Features" },
        { href: "/security/", label: "Security" },
        { href: "/pricing/", label: "Pricing" },
        { href: "/screenshots/", label: "Screenshots" },
        { href: "/docs/", label: "Documentation" },
      ],
    },
    {
      heading: "Get Tearleads",
      links: [
        { href: appUrl, label: "Open web app" },
        { href: "/#download", label: "Downloads" },
      ],
    },
    {
      heading: "Account and legal",
      links: [
        { href: "/manage-subscription/", label: "Manage subscription" },
        { href: "/delete-account/", label: "Delete account" },
        { href: "/privacy-policy/", label: "Privacy Policy" },
        { href: "/terms-of-service/", label: "Terms of Service" },
      ],
    },
  ];
}

function SiteFooter({
  appUrl,
  themeSwitch,
}: {
  readonly appUrl: string;
  readonly themeSwitch: ReactNode;
}) {
  // Build time, like the rest of the static page.
  const year = new Date().getUTCFullYear();
  return (
    <div className="site-footer">
      <nav
        aria-label="Footer"
        className="site-footer-groups"
        id={FOOTER_NAV_ID}
      >
        {footerGroups(appUrl).map((group) => (
          <div key={group.heading}>
            <h2 className="site-footer-heading">{group.heading}</h2>
            <ul className="site-footer-list">
              {group.links.map((link) => (
                <li key={link.href}>
                  <a className="site-footer-link" href={link.href}>
                    {link.label}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="site-footer-meta">
        <p>
          © {year} <span className="site-nowrap">{legalDetails.operator}</span>
        </p>
        {themeSwitch}
      </div>
    </div>
  );
}

export function SiteFrame({
  appUrl,
  children,
  nav,
  themeSwitch,
}: PropsWithChildren<SiteFrameProps>) {
  return (
    <TearleadsFrame
      brandHref="/"
      brandLogo={<TearleadsLogo />}
      className="site-frame"
      footerStart={<SiteFooter appUrl={appUrl} themeSwitch={themeSwitch} />}
      headerActions={
        <>
          {nav}
          <a className="site-app-button" href={appUrl}>
            Open app
          </a>
        </>
      }
    >
      {children}
    </TearleadsFrame>
  );
}
