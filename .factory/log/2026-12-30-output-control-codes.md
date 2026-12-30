# A printed file can no longer control your terminal

A terminal obeys certain hidden codes in the text it shows. They can clear the
screen, change the window title or fill the clipboard. When the agent printed a file
with `cat`, agent-sh passed such codes on. A prepared file was enough.

Now agent-sh drops these codes from everything a turn draws: the output of commands,
search results, the line of a tool, the answer and errors. Colours, tabs and line
breaks stay. Of a progress bar you see the last state, no longer a mix of all states.

Extensions that draw results themselves can still use colours. Other codes are dropped
there too, and images go through `render:image`.

It was tried in the real program, in fish and in bash: before the change the codes
reached the terminal, after it they did not.

The check also found a new error, which is still open and now stands first in
`scan-findings.md`: a command that the agent puts at your prompt can run without your
Enter when it holds a carriage return.
