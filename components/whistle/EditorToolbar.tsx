"use client";
import type { RefObject } from "react";
import { useLanguage } from "./Language";
import { FullscreenButton } from "./FullscreenButton";

type Props = {
  playing: boolean;
  saveStatus: string;
  onlineCount: number;
  multiplayerEnabled: boolean;
  canToggleMultiplayer: boolean;
  onToggleMultiplayer?: () => void;
  connectionStatus: "connecting" | "online" | "offline";
  makeButton: RefObject<HTMLButtonElement | null>;
  onEnter: () => void;
  onExit: () => void;
  onNew: () => void;
  onImport: () => void;
  onSave: () => void;
  notify: (message: string) => void;
};

export function EditorToolbar({
  playing, saveStatus, onlineCount, multiplayerEnabled, canToggleMultiplayer, onToggleMultiplayer, connectionStatus, makeButton, onEnter, onExit, onNew, onImport, onSave, notify,
}: Props) {
  const { language, setLanguage, t } = useLanguage();
  const count = multiplayerEnabled ? onlineCount : 1;
  const countLabel = `${t("접속 인원 (나 포함)")}: ${count}`;
  const connected = multiplayerEnabled && connectionStatus === "online";
  const presenceLabel = !multiplayerEnabled ? t("혼자 플레이") : !connected
    ? t(connectionStatus === "connecting" ? "연결 중" : "연결 끊김")
    : countLabel;
  return (
    <header className="topbar" hidden={playing}>
      <div className="brand-lockup">
        <h1>Whistle</h1>
        {onToggleMultiplayer && <div className="presence-indicator">
          <button type="button" className="presence-count" aria-label={t("함께하기")}
            aria-pressed={multiplayerEnabled} aria-description={presenceLabel} data-connected={connected}
            disabled={!canToggleMultiplayer} onClick={onToggleMultiplayer}>
            <span className="presence-mark" aria-hidden="true" />
          </button>
          <span className="presence-number" aria-label={countLabel}>{count}</span>
        </div>}
      </div>
      <nav className="view-tabs" aria-label={t("화면")}>
        <button
          ref={makeButton}
          className={!playing ? "active" : ""}
          onClick={() => {
            if (playing) onExit();
          }}
        >
          {t("만들기")}
        </button>
        <button
          className={playing ? "active" : ""}
          aria-pressed={playing}
          onClick={() => {
            if (!playing) onEnter();
          }}
        >
          {t("플레이")}
        </button>
      </nav>
      <div className="header-tools">
        <div className="display-tools">
          <div className="language-switch" role="group" aria-label={t("언어")}>
            <button
              lang="ko"
              aria-label="한국어"
              aria-pressed={language === "ko"}
              onClick={() => setLanguage("ko")}
            >
              KO
            </button>
            <span aria-hidden="true">/</span>
            <button
              lang="en"
              aria-label="English"
              aria-pressed={language === "en"}
              onClick={() => setLanguage("en")}
            >
              EN
            </button>
          </div>
          <FullscreenButton notify={notify} />
        </div>
        <div className="file-actions">
          <button onClick={onNew}>{t("다시 시작")}</button>
          <button onClick={onImport} aria-haspopup="dialog">
            {t("불러오기")}
          </button>
          <button
            onClick={onSave}
            aria-haspopup="dialog"
            aria-description={t(saveStatus)}
          >
            {t("파일 저장")}
          </button>
        </div>
      </div>
    </header>
  );
}
