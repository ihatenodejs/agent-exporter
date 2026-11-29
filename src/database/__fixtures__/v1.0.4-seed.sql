-- Synthetic v1.0.4-era data. No real session content, credentials, or paths.
INSERT INTO messages (
  id, session_id, provider, model, input_tokens, output_tokens,
  reasoning_tokens, cache_creation_tokens, cache_read_tokens, cost,
  timestamp, date, created_at
) VALUES
  (
    'legacy-msg-1', 'legacy-session-1', 'anthropic', 'claude-sonnet-4-5',
    1000, 500, 0, 250, 100, 0.125, 1709632801000, '2024-03-05', 1709632800
  ),
  (
    'legacy-msg-2', 'legacy-session-2', 'openai', 'gpt-4o',
    400, 200, 0, 0, 0, 0, 1709719201000, '2024-03-06', 1709719201
  );

INSERT INTO sync_state (provider, last_sync_timestamp, last_message_id) VALUES
  ('opencode', 1709719201000, 'legacy-msg-2'),
  ('ccusage', 1709632800000, NULL);

INSERT INTO harness_state (name, enabled) VALUES
  ('opencode', 1),
  ('ccusage', 0),
  ('codex', 0),
  ('oh-my-pi', 1);

INSERT INTO model_pricing (
  model, input_per_1m, output_per_1m, cache_write_per_1m,
  cache_read_per_1m, provider_name, litellm_model, updated_at
) VALUES
  ('claude-sonnet-4-5', 3, 15, 3.75, 0.3, 'anthropic', 'anthropic/claude-sonnet-4-5', 1709632800000),
  ('gpt-4o', 2.5, 10, 0, 0, 'openai', 'openai/gpt-4o', 1709632800000);

INSERT INTO pricing_sync_state (id, last_sync_timestamp) VALUES (1, 1709632800000);
