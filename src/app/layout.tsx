import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "NYC Transit RAG Copilot",
  description:
    "Operational intelligence RAG copilot for NYC Subway dispatchers with hybrid pgvector + tsvector search and MapLibre GL map grounding.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="antialiased">{children}</body>
    </html>
  );
}
