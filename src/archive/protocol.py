"""Small versioned wire contract shared by the CLI and bounded query service."""

import json

VERSION = 1
PAGE_BYTES = 1024 * 1024
BODY_RESPONSE_BYTES = 512 * 1024
ASSESSMENT_BYTES = 4096
PREVIEW_BYTES = 16 * 1024
CHUNK_BYTES = 64 * 1024


class RequestError(ValueError):
    """A safe error code, never a raw exception containing private paths/text."""

    def __init__(self, code):
        self.code = code
        super().__init__(code)


def envelope(command, result=None, *, error=None):
    payload = {'protocolVersion': VERSION, 'command': command,
               'status': 'failed' if error else 'completed'}
    payload['error' if error else 'result'] = {'code': error} if error else result
    return payload


def encode(payload):
    # Explicit UTF-8 and compact JSON give Python and Node the same byte budget.
    return (json.dumps(payload, ensure_ascii=False, separators=(',', ':'),
                       allow_nan=False) + '\n').encode('utf-8')


def response_size(command, result):
    return len(encode(envelope(command, result)))
