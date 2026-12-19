//go:build !android

package store

import _ "modernc.org/sqlite"

const sqliteDriver = "sqlite"
