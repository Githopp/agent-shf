# Two models answer the same question, side by side

To find out which model is better for a task, you had to ask one, switch, ask
again and scroll.

Now you type `>` on the empty `>` prompt. The prompt becomes `❯❯` and names two
models. Your next question goes to both. While they work, their answers grow in
two columns. When both are done, the whole answers stand one after the other, with
time and tokens.

The first agent is the one of `>`. The second starts with a copy of its
conversation and then keeps its own. ← picks the second model, and the choice is
saved as `">>"` in `agentModes`. Both agents can only read, so they never change
the same files.

`!command` and `!!command` work here too: after `!!make test` both say what
happened. The first agent's next command waits in your prompt, the second's is
only shown. Ctrl-C stops both. Backspace goes back to `>` and forgets the second
agent.

Both models must be on ash, because only one backend runs at a time. `">>": false`
turns the prompt off.
