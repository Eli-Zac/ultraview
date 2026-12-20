#!/bin/bash
# Copies cargo's stderr into $CC_CARGO_LOG, splitting its progress bar
# (redrawn with carriage returns) into lines, and passes everything but the
# bar on to stderr, so the command's own output is as before.
stdbuf -o0 tr "\r" "\n" | tee -a "$CC_CARGO_LOG" | grep -v --line-buffered -E "^ *Building \[|^ *$" >&2
exit 0
