import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";
import AppToaster from "@/components/ui/AppToaster";
import Footer from "@/components/ui/Footer";
import { THEME_COLORS, THEME_INIT_SCRIPT } from "@/lib/theme";

export const metadata: Metadata = {
  title: "PlateDrop | Der anonyme Briefkasten für dein Auto",
  description:
    "Jemandem Bescheid geben, dass sein Licht kaputt ist? Einfach Kennzeichen eingeben und Nachricht hinterlassen. 100% anonym und sicher.",
  openGraph: {
    title: "PlateDrop | Der anonyme Briefkasten für dein Auto",
    description:
      "Jemandem Bescheid geben, dass sein Licht kaputt ist? Einfach Kennzeichen eingeben und Nachricht hinterlassen. 100% anonym und sicher.",
    type: "website",
  },
};

// Barlow (SIL OFL, src/app/fonts/OFL.txt), latin subset, checked in: the build needs no network and
// the CSP stays font-src 'self'.
const barlow = localFont({
  src: [
    { path: "./fonts/barlow-400.woff2", weight: "400" },
    { path: "./fonts/barlow-500.woff2", weight: "500" },
    { path: "./fonts/barlow-600.woff2", weight: "600" },
  ],
  variable: "--font-barlow",
  display: "swap",
});
const barlowSemiCondensed = localFont({
  src: [
    { path: "./fonts/barlow-semi-condensed-600.woff2", weight: "600" },
    { path: "./fonts/barlow-semi-condensed-700.woff2", weight: "700" },
  ],
  variable: "--font-barlow-semi-condensed",
  display: "swap",
});

export const viewport: Viewport = {
  viewportFit: "cover",
  colorScheme: "light dark",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: THEME_COLORS.light },
    { media: "(prefers-color-scheme: dark)", color: THEME_COLORS.dark },
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // The init script sets data-theme before hydration.
    <html
      lang="de"
      className={`h-full antialiased ${barlow.variable} ${barlowSemiCondensed.variable}`}
      suppressHydrationWarning
    >
      <head>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: fester Text aus src/lib/theme.ts, keine Eingabe */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-full flex flex-col">
        {children}
        <Footer />
        <AppToaster />
      </body>
    </html>
  );
}
