import { createRoot } from "react-dom/client";
import { LanguageProvider } from "@/components/whistle/Language";
import ConnectedWorld from "@/components/whistle/ConnectedWorld";
import { validateWorld } from "@/lib/world";
import { MAX_LIBRARY_SIZE } from "@/lib/content-limits";
import "./globals.css";

const world = validateWorld(JSON.parse(document.getElementById("whistle-world")!.textContent!), MAX_LIBRARY_SIZE);
document.title = world.title || "Whistle";
createRoot(document.getElementById("root")!).render(
  <LanguageProvider initialLanguage={document.documentElement.lang === "en" ? "en" : "ko"}>
    <ConnectedWorld savedWorld={world} />
  </LanguageProvider>,
);
