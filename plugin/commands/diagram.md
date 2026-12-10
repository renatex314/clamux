---
description: Draw what was built in this session - flow and architecture - as a terminal diagram, saved with a Mermaid version
argument-hint: "[turn | auto on | auto off]"
allowed-tools: Bash(clamux diagram:*), Bash(git diff:*), Bash(git status:*), Write
---
Arguments: "$ARGUMENTS"

If the arguments are "auto on" or "auto off", run `clamux diagram $ARGUMENTS`, report its answer in one line and stop.

Otherwise draw what was developed in this conversation (only the last turn if the arguments say "turn"):

1. Work from what you changed and already know. Use git diff / git status if that helps; do not re-read whole files
   you already have in context.
2. Print the diagram in a ```text block that fits an 80-column terminal: at most 78 columns and 40 lines.
   Boxes for routes, modules, functions and data; arrows for calls and data flow (──▶, ▼) with a short label.
   Mark what is new with heavy borders (┏━┓ ┃ ┗━┛), what changed with dashed borders (┌╌╌┐ ╎ └╌╌┘) and what
   already existed with light ones (┌─┐ │ └─┘). Keep labels inside boxes short (wrap them over two lines rather
   than widen the box), stack boxes vertically when a row would get too wide, and put notes under a box, not
   beside it. Under the block: one legend line, and one line "Decision: ..." with the main design decision and why.
3. Draw the flow when the work is a flow (request → handler → storage), the architecture when it is structural;
   when both matter, draw them as two separate text blocks, flow first, each within the same limits.
4. Save it to docs/diagrams/<YYYY-MM-DD>-<short-topic>.md in the project (create the folder): a title, the text
   diagram, the same diagram as a ```mermaid block, and the decision line.
5. End with one line: the path of the file.
