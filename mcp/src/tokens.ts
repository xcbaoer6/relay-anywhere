// MCP access tokens for the bridge.
//
// Tokens are bearer secrets handed to a user's agent. The store on disk
// keeps only a SHA-256 hash of each token; the plaintext is printed once
// at issue time and never persisted. Revocation is a timestamp on the
// record and takes effect on the very next request.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface TokenRecord {
  id: string;
  name: string;
  hash: string;
  createdAt: string;
  revokedAt: string | null;
}

interface TokenFile {
  tokens: TokenRecord[];
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export class TokenStore {
  private readonly file: string;
  private data: TokenFile;
  private mtimeMs = 0;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.file = join(stateDir, "tokens.json");
    if (existsSync(this.file)) {
      this.data = JSON.parse(readFileSync(this.file, "utf8")) as TokenFile;
      this.mtimeMs = statSync(this.file).mtimeMs;
    } else {
      this.data = { tokens: [] };
      this.persist();
    }
  }

  /**
   * The store file is shared with the token CLI, which is a separate
   * process: re-read it whenever it changed on disk, so tokens issued
   * or revoked by the CLI take effect without a bridge restart.
   */
  private reloadIfChanged(): void {
    try {
      const mtime = statSync(this.file).mtimeMs;
      if (mtime !== this.mtimeMs) {
        this.data = JSON.parse(readFileSync(this.file, "utf8")) as TokenFile;
        this.mtimeMs = mtime;
      }
    } catch {
      // A store that cannot be read keeps its last known state; verify
      // will simply find nothing new.
    }
  }

  private persist(): void {
    writeFileSync(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    try {
      this.mtimeMs = statSync(this.file).mtimeMs;
    } catch {
      this.mtimeMs = 0;
    }
  }

  /** Issue a new token. Returns the plaintext exactly once. */
  issue(name: string): { record: TokenRecord; plaintext: string } {
    this.reloadIfChanged();
    const plaintext = `ramcp_${randomBytes(24).toString("base64url")}`;
    const record: TokenRecord = {
      id: randomBytes(6).toString("hex"),
      name,
      hash: hashToken(plaintext),
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    this.data.tokens.push(record);
    this.persist();
    return { record, plaintext };
  }

  /** Revoke by id or by name. Returns true when a live token was revoked. */
  revoke(idOrName: string): boolean {
    this.reloadIfChanged();
    const record = this.data.tokens.find(
      (t) => (t.id === idOrName || t.name === idOrName) && t.revokedAt === null,
    );
    if (!record) return false;
    record.revokedAt = new Date().toISOString();
    this.persist();
    return true;
  }

  list(): Omit<TokenRecord, "hash">[] {
    this.reloadIfChanged();
    return this.data.tokens.map(({ hash: _hash, ...rest }) => rest);
  }

  /** Constant-time check of a presented bearer token. */
  verify(presented: string | undefined): TokenRecord | null {
    if (!presented) return null;
    this.reloadIfChanged();
    const candidate = Buffer.from(hashToken(presented), "hex");
    for (const record of this.data.tokens) {
      if (record.revokedAt !== null) continue;
      const stored = Buffer.from(record.hash, "hex");
      if (stored.length === candidate.length && timingSafeEqual(stored, candidate)) {
        return record;
      }
    }
    return null;
  }
}
