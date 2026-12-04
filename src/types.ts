export type Row = Record<string, any>;
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SESSION_SECRET: string;
  APP_NAME?: string;
  ENABLE_PLAY_PROXY?: string;
}
export interface Variables {
  user: Row;
  store: import('./store').Store;
}
