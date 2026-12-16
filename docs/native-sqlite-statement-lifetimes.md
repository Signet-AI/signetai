# Native SQLite statement lifetimes

Owner: `platform/core/crates/signet-core-sqlite/src/storage.rs`.

Retained statements borrow the native connection. The connection therefore lives in a private, never-replaced `Box`; retained statements are destroyed before that box. A streaming cursor similarly owns a boxed statement and destroys its borrowed `Rows` before destroying that statement. The cursor map is destroyed before the connection. These field orders are part of the safety invariant, not cosmetic ordering.

Lifetime extension never crosses the storage crate's public interface. Callers receive numeric handles and borrowed row views valid only during a synchronous callback. The napi shared instance serializes all access with its mutex; explicit close destroys every cursor and statement before releasing the connection and workspace lock. Surviving JavaScript statements then fail closed. Moving the instance between threads is safe only while that exclusive access discipline is preserved; neither the connection nor a statement may be used concurrently.
