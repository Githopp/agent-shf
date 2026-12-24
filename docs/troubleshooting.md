# Troubleshooting

## Common Issues

**Problem**: No response from agent (thinking appears but no text)

**Solutions**:
1. Check API key: `echo $OPENAI_API_KEY`
2. Test the API endpoint directly:
   ```bash
   curl -s "$OPENAI_BASE_URL/models" -H "Authorization: Bearer $OPENAI_API_KEY" | head
   ```
3. Verify the model name is correct for your provider

**Problem**: "context overflow" or response cut off

**Solution**: The conversation is too long for the model. Press Esc on the empty agent prompt and go back to an earlier prompt (what came after it is forgotten), switch to a model with a larger context window, or leave agent-sh and start it again for a new conversation. `/compact` frees nothing by itself: agent-sh ships without a compaction strategy, an extension has to add one (see [Context Management](context-management.md)).

**Problem**: Tool calls not working (agent responds but doesn't use tools)

**Solution**: Some models have limited or no tool/function calling support. Try a more capable model (e.g., deepseek-v4-flash, or a larger model via OpenRouter).

**Problem**: Garbled output, startup banner overwritten, or messy prompt rendering

**Cause**: Powerlevel10k's **instant prompt** feature races with agent-sh's TUI. Instant prompt caches the previous prompt, displays it immediately, redirects stdout/stderr during shell init, then redraws the prompt using cursor-movement sequences — all of which can overwrite agent-sh's output.

**Solution**: Guard the instant prompt block in your `~/.zshrc` so it's skipped inside agent-sh:

```zsh
# Disable p10k instant prompt inside agent-sh (it races with TUI rendering)
if [[ -z "$AGENT_SH" && -r "${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh" ]]; then
  source "${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh"
fi
```

Your normal p10k prompt still works — only the "flash cached prompt then redraw" behavior is disabled.

**Problem**: Launched from fish but the session looks like bash (or vice versa)

**Cause**: `$SHELL` can be stale (common on NixOS, where it stays `/bin/bash` even in a fish session).

**Solution**: agent-sh now prefers the shell it was actually launched from when that is bash, zsh, or fish. Use `--shell /path/to/fish` to override the detection. On NixOS, bash also used to hand itself over to fish from `/etc/bashrc`; agent-sh now suppresses that hand-off while its own bash hooks load.

**Problem**: A read-only agent mode has no shell tools

**Cause**: Read-only shell commands are confined with bubblewrap, and bubblewrap is missing or unprivileged user namespaces are disabled.

**Solution**: Install `bubblewrap` (the Nix package includes it) and verify `bwrap --ro-bind / / --dev /dev --proc /proc --unshare-pid true` succeeds. Without it, read-only modes deliberately hide shell tools and keep only the file-read tools plus `suggest_command`.

## Common Errors

**Error**: "API key not found" or "401 Unauthorized"
- **Cause**: Missing or invalid API key
- **Solution**: Set the appropriate key: `export OPENAI_API_KEY="your-key"`

**Error**: "Invalid model name" or "404 Not Found"
- **Cause**: Model not available at the configured endpoint
- **Solution**: Check available models for your provider. Local providers (Ollama, LM Studio) need the model downloaded first.

**Error**: Stream errors or disconnections
- **Cause**: Network issues or provider rate limits
- **Solution**: The agent will show the error. Try again, or check provider status.

## Debug Mode

Enable debug mode for detailed protocol logging:

```bash
DEBUG=1 DEEPSEEK_API_KEY="$KEY" agent-sh
```

## Getting Help

If you encounter issues:
1. Check the [Usage Guide](usage.md) for provider configuration
2. Try a different model or provider to isolate the problem
3. Check [GitHub issues](https://github.com/guanyilun/agent-sh/issues) for known problems
