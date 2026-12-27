package qwv1

import _ "embed"

// Schema is the .proto source, registered with the schema registry at startup.
//
//go:embed quakewave.proto
var Schema string
