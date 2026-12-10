//! Grant store: scoped, expiring access tokens. Only SHA-256
//! digests are kept, so a state dump never leaks a usable
//! credential.

use super::{Access, State, GRANT_SCOPES, MAX_GRANTS};
use sha2::{Digest, Sha256};
use std::sync::atomic::Ordering;

#[derive(Clone)]
pub(super) struct Grant {
    scope: String,
    expires_at_ms: u64,
}

fn hash(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl State {
    /// Resolve a presented token to an access level: the session token
    /// is full access; a live grant token yields its scope.
    pub fn authenticate(&self, presented: &str) -> Option<Access> {
        if presented == self.token {
            return Some(Access::Full);
        }
        let digest = hash(presented);
        let grants = self.grants.lock().unwrap();
        let grant = grants.get(&digest)?;
        if grant.expires_at_ms <= now_ms() {
            return None;
        }
        match grant.scope.as_str() {
            "watch" => Some(Access::Watch),
            "control" => Some(Access::Control),
            _ => None,
        }
    }

    pub fn create_grant(&self, scope: &str, ttl_seconds: u64) -> Option<(String, String, u64)> {
        if !GRANT_SCOPES.contains(&scope) || ttl_seconds == 0 {
            return None;
        }
        let sequence = self.grant_sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let mut raw = [0u8; 24];
        rand::fill(&mut raw);
        let token: String = raw
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
            .chars()
            .take(43)
            .collect();
        let id = format!("grant-{sequence}");
        let expires = now_ms() + ttl_seconds * 1000;
        let mut grants = self.grants.lock().unwrap();
        grants.retain(|_, g| g.expires_at_ms > now_ms());
        if grants.len() >= MAX_GRANTS {
            return None;
        }
        grants.insert(
            hash(&token),
            Grant {
                scope: scope.to_string(),
                expires_at_ms: expires,
            },
        );
        Some((id, token, expires))
    }

    pub fn revoke_grant(&self, id: &str) -> bool {
        // The store is keyed by token digest; the id -> digest map
        // recorded at creation time is what makes revocation by id
        // possible without storing anything reversible.
        match self.grant_digests.lock().unwrap().remove(id) {
            Some(digest) => self.grants.lock().unwrap().remove(&digest).is_some(),
            None => false,
        }
    }

    pub fn note_grant_digest(&self, id: &str, token: &str) {
        self.grant_digests
            .lock()
            .unwrap()
            .insert(id.to_string(), hash(token));
    }
}
