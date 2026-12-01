import { lazy, Suspense } from "react";
import ConnectedWorld from "@/components/whistle/ConnectedWorld";
import { SceneLoading } from "@/components/whistle/Language";

const ArchivePlayer = lazy(() => import("@/components/whistle/ArchivePlayer"));

export default function Root() {
  const id = new URLSearchParams(location.search).get("play");
  if (id !== null) return <Suspense fallback={<SceneLoading />}><ArchivePlayer id={id} /></Suspense>;
  return <ConnectedWorld />;
}
