export const ARCHIVE_PATH = "/whistle/api/archive";
export const ARCHIVE_FILE_LIMIT = 32 * 1024 * 1024;
export const MAX_ARCHIVE_INTRO = 80;
export const archiveIdPattern = /^[0-9a-f]{64}$/;
export const archivePinPattern = /^[0-9]{4}$/;
export const archivePinPrompt = "삭제용 암호 숫자 네 자리를 입력하세요.";

export type ArchiveKind = "edit" | "play";
export type ArchiveEntry = { id: string; title: string; intro?: string; updatedAt: string; owned: boolean };
export type PlayArchiveDetails = { title: string; intro: string };
export type ArchivePage = { items: ArchiveEntry[]; cursor?: string };
