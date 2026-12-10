---
description: Continue this conversation in a fresh one, from a handoff document it writes (later turns get much cheaper)
argument-hint: "[model to continue with, e.g. sonnet]"
allowed-tools: Bash(clamux handoff:*)
---
!`clamux handoff --detach $ARGUMENTS`

Tell the user, in one line, what the output above says. Do nothing else in this reply: the handoff starts when it ends.
