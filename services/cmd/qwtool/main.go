// Command qwtool holds the offline jobs: exporting travel times, recording a
// run for the public site, and the benchmark's windowing and association steps.
// The last two call the same packages the services run.
package main

import (
	"fmt"
	"os"
)

func main() {
	commands := map[string]func([]string) error{
		"traveltimes": travelTimes,
		"record":      record,
		"windows":     windows,
		"associate":   associate,
		"audit":       audit,
		"reconnect":   reconnect,
	}
	if len(os.Args) < 2 || commands[os.Args[1]] == nil {
		fmt.Fprintln(os.Stderr, "usage: qwtool traveltimes|record|windows|associate|audit|reconnect [flags]")
		os.Exit(2)
	}
	if err := commands[os.Args[1]](os.Args[2:]); err != nil {
		fmt.Fprintln(os.Stderr, "qwtool:", err)
		os.Exit(1)
	}
}
