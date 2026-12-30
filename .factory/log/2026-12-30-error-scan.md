# A scan of the whole project, and its eight worst errors fixed

25 small agents (Mistral 5 Flash) each read a group of files that belong together.
They reported 138 errors. Each one was checked against the code: 134 were real.

The eight worst are fixed:

- `cd` into a folder named `100%` ended agent-sh.
- An emoji at the shell prompt arrived as broken characters.
- A paste that came in two parts could switch the trigger keys off.
- A message sent during an answer deleted the table being written.
- A backend that could not start stayed active, and could be saved as the default.
- Escape sequences in a file reached the terminal through the diff. They are shown
  as `␛` now.
- `auth login` lost a key that was piped in without a final newline.
- With a local model server as the only provider, agent-sh did not start.

Each fix has a test that fails without it. Folder names and emoji were also tried in
the real program, in fish and in bash.

The other errors are in `scan-findings.md`, worst first. The first one is new: the
output of a command can still send escape sequences to the terminal.
