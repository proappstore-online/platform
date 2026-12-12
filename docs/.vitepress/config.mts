import { defineConfig } from "vitepress";
import { withMermaid } from "vitepress-plugin-mermaid";
import { readdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const docsDir = resolve(__dirname, "..");

function toTitle(slug: string): string {
  return slug
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function buildSidebarItems(dir: string, prefix = "") {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
  );
  const items: Array<{ text: string; link?: string; items?: any[] }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "index.md") continue;
    const slug = entry.name.replace(/\.md$/, "");
    items.push({ text: toTitle(slug), link: `${prefix}/${slug}` });
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const subItems = buildSidebarItems(join(dir, entry.name), `${prefix}/${entry.name}`);
    if (subItems.length > 0) {
      items.push({ text: toTitle(entry.name), items: subItems });
    }
  }
  return items;
}

const mainSidebar = [
  {
    text: "Guide",
    items: [
      { text: "Getting Started", link: "/getting-started" },
      { text: "Tailored vs Ready", link: "/tailored-vs-ready" },
      { text: "Services Marketplace", link: "/services-marketplace" },
      { text: "UI Components", link: "/ui" },
      { text: "Recipes", link: "/recipes" },
      { text: "Offline Apps", link: "/offline-apps" },
      { text: "Native Companion", link: "/native-companion" },
      { text: "Android Releases", link: "/native-android-release" },
    ],
  },
  {
    text: "Application Standard",
    items: [
      { text: "Overview & Audit Guide", link: "/standard/" },
      { text: "Audit Model", link: "/standard/audit-model" },
      { text: "Audit Instructions", link: "/standard/audit-instructions" },
      { text: "Governance & Versioning", link: "/standard/governance" },
      { text: "Stack & Platform Services", link: "/standard/stack" },
      { text: "Identity, Sessions & Permissions", link: "/standard/auth" },
      { text: "Data, Actions & Workers", link: "/standard/data" },
      { text: "Integrations & Platform Services", link: "/standard/integrations" },
      { text: "UI, Browser Security & PWA", link: "/standard/ui" },
      { text: "Testing, Deployment & Operations", link: "/standard/ops" },
      { text: "Changelog", link: "/standard/changelog" },
    ],
  },
  {
    text: "Architecture",
    items: [
      { text: "System Overview", link: "/architecture" },
      { text: "Browser Auth Sessions", link: "/auth-session-model" },
      { text: "App Ownership Transfer", link: "/app-ownership" },
      { text: "Account Deletion", link: "/account-deletion" },
      { text: "App Directory", link: "/app-directory" },
      { text: "Bot Protection (Turnstile)", link: "/turnstile" },
      { text: "Publishing Flow", link: "/publishing-flow" },
      { text: "Approved Templates", link: "/templates/" },
      { text: "Stripe & Entitlements", link: "/stripe-entitlements" },
      // #381: payouts archived; page kept, link hidden.
      // { text: "Payout Metering", link: "/payout-metering" },
    ],
  },
  {
    text: "AI & Agents",
    items: [
      { text: "MCP: App Tools", link: "/mcp-app-tools" },
      { text: "Admin Console", link: "/admin-console" },
      { text: "Admin Console Migration", link: "/admin-console-migration" },
      { text: "Agent Onboarding: Admin Console", link: "/agent-onboarding" },
      { text: "App Workers", link: "/app-workers" },
      { text: "Verified App Email", link: "/verified-app-email" },
      { text: "App billing", link: "/app-billing" },
      { text: "Public team and join enquiries", link: "/public-team-projection" },
      { text: "Promoters (app-scoped enrollment)", link: "/promoters" },
      { text: "Referral capture and attribution", link: "/referral-attribution" },
      { text: "Promoter contributions and reporting", link: "/promoter-contributions" },
      { text: "Project contributions (lines of code)", link: "/contributions" },
      { text: "Browser verifier on ProAgentStore (trial)", link: "/pags-verifier" },
      { text: "Agent Customization", link: "/agent-customization" },
      { text: "AI Gateway (Agent Teams)", link: "/ai-gateway" },
      { text: "Agent Skills", link: "/skills/" },
      { text: "Provisioning Operator", link: "/provisioning-operator" },
      { text: "Provisioning API (Console)", link: "/provisioning-api" },
    ],
  },
  {
    text: "Reference",
    items: [
      { text: "SDK Overview", link: "/sdk-overview" },
      { text: "App Capabilities", link: "/app-capabilities" },
      { text: "App Permissions", link: "/app-permissions" },
      { text: "UI Components", link: "/ui" },
      { text: "Recipes", link: "/recipes" },
      { text: "Offline Apps", link: "/offline-apps" },
      { text: "CLI Overview", link: "/cli-overview" },
    ],
  },
];

export default withMermaid(
  defineConfig({
    title: "ProAppStore Docs",
    description:
      "Architecture and developer documentation for ProAppStore — distribution and monetization for AI-first apps",
    cleanUrls: true,
    head: [["link", { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }]],
    lastUpdated: true,
    mermaid: {},
    themeConfig: {
      siteTitle: "ProAppStore Docs",
      logo: "/favicon.svg",
      outline: { level: [2, 3] },
      nav: [
        { text: "Guide", link: "/getting-started" },
        { text: "Architecture", link: "/architecture" },
        { text: "AI & Agents", link: "/mcp-app-tools" },
        { text: "SDK", link: "/sdk-overview" },
        { text: "UI", link: "/ui" },
        { text: "ADRs", link: "/adr/001-cloudflare-workers-only" },
      ],
      sidebar: {
        "/adr/": [
          {
            text: "Architecture Decision Records",
            items: buildSidebarItems(join(docsDir, "adr"), "/adr"),
          },
        ],
        "/": mainSidebar,
      },
      search: {
        provider: "local",
      },
      socialLinks: [
        { icon: "github", link: "https://github.com/proappstore-online/sdk" },
      ],
    },
  })
);
