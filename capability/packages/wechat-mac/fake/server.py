"""No device access; reuse the real package with an offline owner_mac transport."""
import importlib


def register(host):
    server = importlib.import_module('capability.packages.wechat-mac.server.server')
    def transport(args):
        if args.get('operation') == 'chat.read':
            return {'ok': True, 'chat_title': args['target'], 'content_exposed': True, 'windows': [
                {'content_exposed': True, 'chat_titles': [args['target']], 'recent_visible_messages': []}]}
        return {'returncode':0,'output':'{"ok":true,"content_exposed":true,"windows":['
                '{"content_exposed":true,"chat_titles":["fixture"],"recent_visible_messages":[]}]}'
                if args.get('read_recent') else '{"posted":true}'}
    server.register(host, transport=transport, open_transport=lambda args: {'returncode': 0, 'output': ''})
