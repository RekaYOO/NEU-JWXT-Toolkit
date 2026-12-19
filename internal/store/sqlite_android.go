package store

import _ "github.com/mattn/go-sqlite3"

// Use Android's libc through the NDK. Direct Linux lstat calls are blocked
// by the Android app sandbox on x86_64, even for private database files.
const sqliteDriver = "sqlite3"
