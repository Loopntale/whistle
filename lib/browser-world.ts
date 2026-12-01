import { abstractWorld, validateWorld, type World } from "./world.ts";
import { MAX_LIBRARY_SIZE } from "./content-limits.ts";

export type MeetingIdentity = { id: string; token: string };
export type SavedRound = MeetingIdentity & { room: string };
export type BrowserWorldStore = ReturnType<typeof browserWorldStore>;
let opening:Promise<IDBDatabase> | undefined;
let connected:IDBDatabase | undefined;
function database() {
  return opening ??= new Promise<IDBDatabase>((resolve,reject)=>{
    const request=indexedDB.open("whistle-browser-worlds",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("worlds");
    request.onerror=()=>{opening=undefined;reject(request.error);};
    request.onsuccess=()=>{
      const db=request.result;
      connected=db;
      db.onversionchange=()=>{db.close();opening=undefined;connected=undefined;};
      resolve(db);
    };
  });
}
async function read<T>(key:string):Promise<T | undefined> {
  const db=await database();
  return new Promise((resolve,reject)=>{
    const request=db.transaction("worlds","readonly").objectStore("worlds").get(key);
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
export async function archiveWriterKey(): Promise<string> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("worlds", "readwrite");
    const store = transaction.objectStore("worlds");
    const slot = JSON.stringify(["archive", "writer"]);
    const request = store.get(slot);
    let key: string;
    request.onsuccess = () => {
      key = request.result;
      if (typeof key === "string" && /^[0-9a-f]{64}$/.test(key)) return;
      key = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
      store.put(key, slot);
    };
    transaction.oncomplete = () => resolve(key);
    transaction.onabort = () => reject(transaction.error);
  });
}

export function browserWorldStore(room:string,tab:string) {
  const key=JSON.stringify(["document",tab]),latest=JSON.stringify(["document","latest"]);
  const roundKey=JSON.stringify(["active-round",tab]);
  function write(change: (store: IDBObjectStore) => void) {
    const save = (db: IDBDatabase) => new Promise<void>((resolve,reject) => {
      const tx = db.transaction("worlds","readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      change(tx.objectStore("worlds"));
    });
    return connected ? save(connected) : database().then(save);
  }
  function putDocument(store: IDBObjectStore, world: World) {
    store.put(world,key);
    store.put(key,latest);
  }
  return {
    readRound: () => read<SavedRound>(roundKey),
    async read() {
      const own=await read<World>(key);
      if(own)return own;
      const previous=await read<string>(latest);
      if(previous) {
        const [, previousTab] = JSON.parse(previous);
        return await read<World>(previous) ?? read<World>(JSON.stringify(["before-round",previousTab]));
      }
      const legacy=await read<World>(JSON.stringify([room,tab]));
      if(legacy)return legacy;
      const previousRoom=await read<string>(JSON.stringify([room,"latest"]));
      if(previousRoom)return read<World>(previousRoom);
      const stored=sessionStorage.getItem("whistle.world.tab.v1")??localStorage.getItem("whistle.world.v2");
      if(stored!==null)return JSON.parse(stored);
      const old=localStorage.getItem("whistle.world.v1");
      return old!==null?abstractWorld(validateWorld(JSON.parse(old),MAX_LIBRARY_SIZE)):undefined;
    },
    write(world: World) {
      return write(store => putDocument(store, world));
    },
    startRound(world: World, identity: MeetingIdentity) {
      return write(store => {
        store.put({room,...identity},roundKey);
        putDocument(store,world);
      });
    },
    async endRound(current: World) {
      const world = {...current,connectionFootings:[]};
      await write(store => {
        putDocument(store,world);
        store.delete(roundKey);
      });
      return world;
    },
  };
}
