# `!!command`: the agent looks at the result

In an agent prompt, `!make test` runs the command in your shell, and the agent
says nothing about it. To hear what an error means, you had to ask afterwards.

Now there is `!!make test`. The command runs in your shell in the same way. When
it is over, the agent is asked by itself what happened and what it means. If a
next command makes sense, it waits in the line as `!!command`: Enter runs it, and
the agent looks at that one too. Delete one `!` to only run it.

Good to know:

- The agent sees the output when the command is over, not while it runs. A
  command that does not end by itself is looked at after Ctrl-C.
- It works on every key, also with the terminal history off. Then the agent sees
  this one command and nothing else.
- It is your own shell, so a read-only key does not hold the command back.

One old mistake went away with it. A `!command` with an open quote, cancelled
with Ctrl-C, made the agent prompt open again after your next command.
