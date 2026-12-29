"""Manual CLI stays compatible; --machine opts into the desktop wire contract."""

import argparse
import json
import sys

from .protocol import (ASSESSMENT_BYTES, BODY_RESPONSE_BYTES, PAGE_BYTES, RequestError, encode, envelope)
from .assessment import assess_archive
from .queries import message_body, message_page

from .managed import import_managed_archive, inspect_archive


class MachineArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise RequestError('invalid_arguments')


def main():
    machine = '--machine' in sys.argv[1:]
    command = 'unknown'
    try:
        return _run(machine)
    except Exception as exc:
        if not machine:
            raise
        # Exception strings can contain paths, sender names or raw export text.
        command = next((arg for arg in sys.argv[1:] if arg in
                        ('runtime', 'import', 'resume', 'inspect', 'assess', 'messages', 'body')), command)
        code = exc.code if isinstance(exc, RequestError) else 'archive_operation_failed'
        sys.stdout.buffer.write(encode(envelope(command, error=code)))
        return 1


def _run(machine):
    parser_type = MachineArgumentParser if machine else argparse.ArgumentParser
    parser = parser_type(description='Import or inspect a local chat archive')
    parser.add_argument('--machine', action='store_true')
    commands = parser.add_subparsers(dest='command', required=True)
    create = commands.add_parser('import')
    create.add_argument('source')
    create.add_argument('destination')
    resume = commands.add_parser('resume')
    resume.add_argument('destination')
    inspect = commands.add_parser('inspect')
    inspect.add_argument('destination')
    inspect.add_argument('--verify-files', action='store_true')
    assess = commands.add_parser('assess')
    assess.add_argument('destination')
    assess.add_argument('--expected-archive-id')
    assess.add_argument('--expected-source')
    commands.add_parser('runtime')
    page = commands.add_parser('messages')
    page.add_argument('destination')
    page.add_argument('--cursor')
    page.add_argument('--limit', type=int, default=100)
    body = commands.add_parser('body')
    body.add_argument('destination')
    body.add_argument('message_id', type=int)
    body.add_argument('--cursor')
    args = parser.parse_args()
    if args.command == 'runtime':
        if sys.version_info < (3, 12):
            raise RequestError('unsupported_python')
        result = {'pythonVersion': list(sys.version_info[:3])}
    elif args.command == 'messages':
        result = message_page(args.destination, cursor=args.cursor, limit=args.limit)
    elif args.command == 'body':
        result = message_body(args.destination, args.message_id, cursor=args.cursor)
    elif args.command == 'assess':
        result = assess_archive(args.destination, expected_archive_id=args.expected_archive_id,
                                expected_source=args.expected_source)
    elif args.command == 'inspect':
        result = inspect_archive(args.destination, verify_files=args.verify_files)
    else:
        result = import_managed_archive(args.source if args.command == 'import' else None,
                                       args.destination)
    if args.command in ('import', 'resume', 'inspect'):
        # Do not transmit filenames, parser diagnostics or the inventory to the UI.
        result = {key: result[key] for key in ('archiveId', 'messageCount', 'assetCount', 'fileCount')}
    if machine:
        data = encode(envelope(args.command, result))
        cap = (ASSESSMENT_BYTES if args.command == 'assess' else
               BODY_RESPONSE_BYTES if args.command == 'body' else PAGE_BYTES)
        if len(data) > cap:
            raise RequestError('response_too_large')
        sys.stdout.buffer.write(data)
    else:
        print(json.dumps(result, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
