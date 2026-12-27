import json
import sys

from plugins.memory.signet import SignetMemoryProvider

session, home, project = sys.argv[1:4]
provider = SignetMemoryProvider()
provider.initialize(session, hermes_home=home, platform="cli", cwd=project)
messages = []
prompt = ""


def step(command):
    global prompt
    text = command.get("text", "")
    if command["step"] == "prompt":
        prompt = text
        messages.append({"role": "user", "content": text})
        provider.on_turn_start(len(messages), text)
        return provider.prefetch(text, session_id=session)
    if command["step"] == "reply":
        messages.append({"role": "assistant", "content": command["before"], "tool_calls": [{"id": "1"}]})
        messages.append({"role": "tool", "tool_call_id": "1", "content": "ok"})
        messages.append({"role": "assistant", "content": text})
        provider.sync_turn(prompt, text, session_id=session, messages=messages)
        return None
    if command["step"] == "compact":
        added = provider.on_pre_compress(messages)
        provider.on_session_end(messages)
        messages[:] = [{"role": "user", "content": text}]
        provider.on_session_switch(session, parent_session_id=session, reset=False, reason="compression")
        return added
    provider.on_session_end(messages)
    provider.shutdown()
    return None


for line in sys.stdin:
    print(json.dumps({"result": step(json.loads(line))}), flush=True)
