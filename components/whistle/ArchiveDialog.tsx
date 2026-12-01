import { useEffect, useId, useRef, useState } from "react";
import { deleteArchivedWorld, listWorlds, openArchivedWorld, publishWorld, updateArchivedPlay } from "@/lib/archive";
import { ARCHIVE_FILE_LIMIT, MAX_ARCHIVE_INTRO, archivePinPattern, archivePinPrompt, type ArchiveEntry, type ArchiveKind } from "@/lib/archive-protocol";
import { MAX_WORLD_TITLE, validateWorld, type World } from "@/lib/world";
import { Dialog } from "./Dialogs";
import { useLanguage, userErrorMessage } from "./Language";

type Props = {
  onOpen: (world: World, scope: string) => Promise<boolean | string>;
  onClose: () => void;
  importScope: string;
};
type Action = { type: "delete" | "manage"; item: ArchiveEntry } | { type: "upload"; world: World };
const jsonUploadNotice = "JSON 파일로 올려주세요";

export function ArchiveIntroField({ value, onChange, required = true, autoFocus = false }: {
  value: string; onChange: (intro: string) => void; required?: boolean; autoFocus?: boolean;
}) {
  const { t } = useLanguage();
  const id = useId();
  return <div className="field archive-name">
    <div className="archive-intro-label"><label htmlFor={id}>{t("소개")}</label><span aria-hidden="true">{value.length}/{MAX_ARCHIVE_INTRO}</span></div>
    <input id={id} value={value} onChange={e => onChange(e.target.value)} maxLength={MAX_ARCHIVE_INTRO} required={required} autoFocus={autoFocus} />
  </div>;
}

export function ArchivePinField({ value, onChange, autoFocus = false }: { value: string; onChange: (pin: string) => void; autoFocus?: boolean }) {
  const { t } = useLanguage();
  return <label className="field archive-name">{t(archivePinPrompt)}
    <input type="password" inputMode="numeric" autoComplete="off" pattern={archivePinPattern.source} maxLength={4}
      required autoFocus={autoFocus} value={value} onChange={e => onChange(e.target.value)} />
  </label>;
}

export function ArchiveDialog(props: Props) {
  const { t } = useLanguage();
  const [kind, setKind] = useState<ArchiveKind>("edit");
  return <Dialog title={t("아카이브")} onClose={props.onClose} className="archive-dialog">
    <div className="dialog-tabs">{(["edit", "play"] as const).map(key =>
      <button key={key} aria-pressed={kind === key} className={kind === key ? "active" : ""} onClick={() => setKind(key)}>
        {t(key === "edit" ? "만들기용" : "플레이용")}
      </button>)}</div>
    <ArchiveList key={kind} kind={kind} {...props} />
  </Dialog>;
}

function ArchiveList({ kind, onOpen, onClose, importScope }: Props & { kind: ArchiveKind }) {
  const { t } = useLanguage();
  const [items, setItems] = useState<ArchiveEntry[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [listFailed, setListFailed] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  const [name, setName] = useState("");
  const [intro, setIntro] = useState("");
  const [password, setPassword] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const current = useRef<AbortController | null>(null);
  const open = useRef(onOpen);
  open.current = onOpen;
  function start() {
    current.current?.abort();
    current.current = new AbortController();
    setError(""); setLoading(true);
    return current.current.signal;
  }
  function showForm(next: Action | null) {
    setAction(next);
    setName(next?.type === "upload" ? next.world.title.slice(0, MAX_WORLD_TITLE) : next?.item.title ?? "");
    setIntro(next?.type === "manage" ? next.item.intro ?? "" : "");
    setPassword(""); setError("");
  }
  async function load(after?: string) {
    const signal = start();
    setListFailed(false);
    try {
      const page = await listWorlds(kind, after, signal);
      if (signal.aborted) return;
      setItems(previous => {
        const all = new Map((after ? previous : []).map(item => [item.id, item]));
        for (const item of page.items) all.set(item.id, item);
        return [...all.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      });
      setCursor(page.cursor);
    } catch (e) {
      if (!signal.aborted) { setListFailed(true); setError(userErrorMessage(e, "아카이브 요청에 실패했습니다.")); }
    } finally { if (!signal.aborted) setLoading(false); }
  }
  useEffect(() => {
    void load();
    return () => current.current?.abort();
  }, []);
  async function select(id: string, scope: string) {
    const signal = start();
    try {
      const world = await openArchivedWorld(id, signal);
      if (signal.aborted) return;
      const result = await open.current(world,scope);
      if (signal.aborted) return;
      if (typeof result === "string") setError(result);
      else if (result) onClose();
    } catch (e) {
      if (!signal.aborted) setError(userErrorMessage(e, "세계를 불러오지 못했습니다. 다시 시도해 주세요."));
    } finally { if (!signal.aborted) setLoading(false); }
  }

  async function choosePlayFile(file: File) {
    const signal = start();
    try {
      if (!/\.json$/i.test(file.name) && file.type !== "application/json") throw new Error(jsonUploadNotice);
      if (file.size > ARCHIVE_FILE_LIMIT) throw new Error("아카이브에는 32MiB 이하의 파일을 저장할 수 있습니다.");
      const world = validateWorld(JSON.parse(await file.text()), "playback");
      if (signal.aborted) return;
      showForm({ type: "upload", world });
      if (!world.title.trim()) setName(file.name.replace(/(?:\.whistle)?\.json$/i, "").slice(0, MAX_WORLD_TITLE));
    } catch (e) {
      if (!signal.aborted) {
        setError(e instanceof SyntaxError ? jsonUploadNotice : userErrorMessage(e, "지원하지 않는 파일 형식입니다."));
      }
    } finally { if (!signal.aborted) setLoading(false); }
  }

  const title = name.trim();
  const shortIntro = intro.trim();
  const changes = action?.type === "manage" ? {
    ...(title !== action.item.title.trim() && { title }),
    ...(shortIntro !== (action.item.intro ?? "").trim() && { intro: shortIntro }),
  } : {};
  const pinReady = !loading && archivePinPattern.test(password);
  const submitDisabled = !pinReady || (action?.type === "upload" && (!title || !shortIntro)) ||
    (action?.type === "manage" && (!Object.keys(changes).length || changes.title === "" || changes.intro === ""));
  async function submit(next: Action) {
    if (!pinReady) return;
    const signal = start();
    try {
      if (next.type === "upload") {
        const blob = new Blob([JSON.stringify({ ...next.world, title })], { type: "application/json" });
        const saved = await publishWorld(blob, "play", password, { source: "file", intro: shortIntro });
        if (signal.aborted) return;
        const entry = { ...saved, title, intro: shortIntro, owned: true };
        setItems(previous => [entry, ...previous.filter(item => item.id !== saved.id)]);
      } else if (next.type === "manage") {
        const details = await updateArchivedPlay(next.item.id, changes, password, signal);
        if (signal.aborted) return;
        setItems(previous => previous.map(item => item.id === next.item.id ? { ...item, ...details } : item));
      } else {
        await deleteArchivedWorld(kind, next.item.id, password, signal);
        if (signal.aborted) return;
        setItems(previous => previous.filter(item => item.id !== next.item.id));
      }
      showForm(null);
    } catch (e) {
      if (!signal.aborted) setError(userErrorMessage(e, "아카이브 요청에 실패했습니다."));
    } finally { if (!signal.aborted) setLoading(false); }
  }

  if (action) return <form className="archive-form" onSubmit={e => { e.preventDefault(); if (!submitDisabled) void submit(action); }}>
    <h3>{action.type === "upload" ? t("파일 올리기") : action.item.title || t("이름 없는 세계")}</h3>
    {action.type !== "delete" && <>
      <label className="field archive-name">{t("파일 이름")}
        <input autoFocus value={name} maxLength={MAX_WORLD_TITLE} onChange={e => setName(e.target.value)} required={action.type === "upload" || !!action.item.title} />
      </label>
      <ArchiveIntroField value={intro} onChange={setIntro} required={action.type === "upload" || !!action.item.intro} />
    </>}
    <ArchivePinField value={password} onChange={setPassword} autoFocus={action.type === "delete"} />
    {error && <p role="alert">{t(error)}</p>}
    <div className={action.type === "manage" ? "file-choices archive-edit-actions" : "file-choices"}>
      {action.type === "manage" && <button type="button" disabled={!pinReady} onClick={() => void submit({ type: "delete", item: action.item })}>{t("삭제")}</button>}
      <button type="button" disabled={loading} onClick={() => showForm(null)}>{t("취소")}</button>
      <button disabled={submitDisabled}>
        {t(action.type === "delete" ? "삭제" : "저장")}
      </button>
    </div>
  </form>;

  return <>
    {kind === "play" && <>
      <button className="archive-upload" disabled={loading} onClick={() => fileInput.current?.click()}>{t("파일 올리기")}</button>
      <input hidden ref={fileInput} type="file" accept=".json,.whistle.json,application/json" aria-label={t("파일 올리기")}
        onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void choosePlayFile(file); }} />
    </>}
    {error && <p role="alert">{t(error)}</p>}
    {items.length > 0 && <ul className="archive-list">{items.map(item => {
      const label = item.title || t("이름 없는 세계");
      return <li key={item.id}>
        <div className="archive-row">
          {kind === "play"
            ? <a className="archive-open archive-play-open" href={"?play=" + item.id} target="_blank" rel="noopener noreferrer"
                aria-label={label} aria-describedby={item.intro ? "archive-intro-" + item.id : undefined}>
                <span>{label}</span>
                {item.intro && <span className="archive-intro" id={"archive-intro-" + item.id}>{item.intro}</span>}
              </a>
            : <button className="archive-open" disabled={loading} onClick={() => void select(item.id,importScope)}>{label}</button>}
          <button className="archive-row-action" disabled={loading} onClick={() => showForm({ type: kind === "play" ? "manage" : "delete", item })}>
            {t(kind === "play" ? "수정" : "삭제")}
          </button>
        </div>
      </li>;
    })}</ul>}
    {loading && <p role="status">{t("불러오는 중…")}</p>}
    {!loading && !error && !items.length && !cursor && <p>{t("아직 공개된 세계가 없습니다.")}</p>}
    {!loading && (cursor || listFailed) && <button onClick={() => void load(cursor)}>{t(listFailed ? "다시 시도" : "더 보기")}</button>}
  </>;
}
