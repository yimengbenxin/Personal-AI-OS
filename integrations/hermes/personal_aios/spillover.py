"""Host archive tools through Hermes' public tool registration contract."""
import json
import os
import re
from contextlib import ExitStack
from functools import partial
from pathlib import Path

from tools import file_tools
from tools.file_operations import ShellFileOperations, normalize_read_pagination, normalize_search_pagination
from tools.file_operations_common import DEFAULT_READ_LIMIT, ReadResult, SearchMatch, SearchResult
from tools.tool_output_limits import get_max_line_length
from tools.tool_result_storage import expired_archive_fields, get_spillover_dir, is_spillover_path


class SpilloverFileOperations(ShellFileOperations):
    @staticmethod
    def _display_rows(path, width):
        position = 0
        with open(path, encoding="utf-8", errors="replace", newline="") as source:
            while row := source.readline(width):
                yield row.rstrip("\n"), position
                position += len(row.encode("utf-8"))

    def read_file(self, path, offset=1, limit=DEFAULT_READ_LIMIT):
        width = get_max_line_length()
        page, total = [], 0
        try:
            for total, (row, _) in enumerate(self._display_rows(path, width), 1):
                if offset <= total < offset + limit:
                    page.append(row)
            file_size = os.path.getsize(path)
        except FileNotFoundError:
            return ReadResult(error=f"File not found: {path}")
        truncated = offset + len(page) - 1 < total
        hint = f"Spillover display rows wrap at {width} characters; offset/limit count display rows."
        if truncated:
            hint += f" Use offset={offset + len(page)} to continue."
        return ReadResult(content=self._add_line_numbers("\n".join(page), offset) if page else "",
                          total_lines=total, file_size=file_size, truncated=truncated, hint=hint)

    def _grep_cmd(self, head, pattern, output_mode, context, file_glob=None):
        if output_mode == "content":
            # GNU grep ignores context with -o; retain byte offsets for full rows.
            head = [*head, "-b", "--null"]
            if not context:
                head.append("-o")
        return super()._grep_cmd(head, pattern, output_mode, context, file_glob)

    def _run_search_pipeline(self, cmd_parts, output_mode, limit, offset, context, **kwargs):
        if output_mode != "content":
            return super()._run_search_pipeline(cmd_parts, output_mode, limit, offset, context, **kwargs)
        from bisect import bisect_right
        from tools.file_operations_search import _search_stdout_and_limit

        shell = kwargs.get("line_cap", False)
        if shell:
            cmd_parts = [*cmd_parts, "|", "cut", "-c1-2000"]
        else:
            cmd_parts[1:1] = ["-o", "-b", "--null"]
        executed = self._run_rg_bounded(cmd_parts, offset + limit + (200 if context else 1),
            timeout=60, merge_stderr=True, native_ok=not shell, shell_prefix="set -o pipefail; ")
        output, reason = _search_stdout_and_limit(executed)
        if executed.exit_code not in {0, 1, 124, 141}:
            return SearchResult(error=f"Search failed: {output}")
        starts, matches = {}, []
        for row in output.split("\n"):
            if row in {"", "--"}:
                continue
            path, fields = row.split("\0", 1)
            _, position, text = re.fullmatch(r"\d+([:-])(\d+)\1(.*)", fields).groups()
            if path not in starts:
                starts[path] = [position for _, position in self._display_rows(path, get_max_line_length())]
            matches.append(SearchMatch(path=path, line_number=bisect_right(starts[path], int(position)),
                                       content=text[:500]))
        return SearchResult(matches=matches[offset:offset + limit], total_count=len(matches),
            truncated=len(matches) > offset + limit or bool(reason), limit_reason=reason,
            warning="Spillover matches use read_file display rows; page the result for surrounding context.")


def dispatch(native, tool_name, args, **kwargs):
    task_id = kwargs.get("task_id") or "default"
    path = args.get("path", "" if tool_name == "read_file" else ".")
    if path is None or file_tools.get_nt_namespace_error(path):
        return native(args, **kwargs)
    resolved = str(file_tools._resolve_path_for_task(path, task_id))
    if not is_spillover_path(resolved):
        return native(args, **kwargs)
    denied = file_tools.get_read_block_error(resolved)
    if denied:
        return file_tools.tool_error(denied)
    try:
        return host_result(tool_name, args, task_id, path, resolved)
    except (OSError, ValueError) as exc:
        return file_tools.tool_error(str(exc))


def host_result(tool_name, args, task_id, path, resolved):
    from tools.environments.local import LocalEnvironment
    with ExitStack() as resources:
        env = LocalEnvironment(cwd=str(get_spillover_dir()))
        resources.callback(env.cleanup)
        operations = SpilloverFileOperations(env)
        if tool_name == "read_file":
            kind = file_tools._special_file_kind(Path(resolved))
            if kind is not None:
                return file_tools.tool_error(f"'{path}' is {kind}, not a regular file")
            offset, limit = normalize_read_pagination(args.get("offset", 1), args.get("limit", DEFAULT_READ_LIMIT))
            cached = file_tools._check_not_found_cache("read", resolved, task_id)
            if cached is not None:
                return cached
            dedup_key = (resolved, offset, limit)
            with file_tools._read_tracker_lock:
                task = file_tools._task_data(task_id)
                cached_version = task["dedup"].get(dedup_key)
                served = dedup_key in task["dedup_generation_reads"]
            version = file_tools._file_metadata(resolved)
            if cached_version is not None and not file_tools.is_background_review() and version == cached_version and served:
                return file_tools._dedup_stub_or_block(task, dedup_key, path)
            result = operations.read_file(resolved, offset, limit)
            body = result.to_dict()
            if result.error:
                if result.error.startswith("File not found:"):
                    body.update(expired_archive_fields(resolved))
                    file_tools._record_not_found("read", resolved, task_id, json.dumps(body, ensure_ascii=False))
            else:
                maximum = file_tools._get_max_read_chars()
                if len(result.content) > maximum:
                    result.content = file_tools._apply_char_budget(body, result.content, offset, result.total_lines, maximum)
                body["content"] = file_tools.redact_sensitive_text(result.content, file_read=True,
                    secret_file=file_tools._is_secret_file_arg(resolved))
                conflicts = file_tools.count_conflict_blocks(body["content"])
                if conflicts:
                    body["conflict_blocks"] = conflicts
                end = body.get("next_offset", offset + limit) - 1
                count = file_tools._record_successful_read(task, task_id, path, resolved, offset, limit, dedup_key,
                    partial=offset > 1 or bool(body["truncated"]), redacted=body["content"] != result.content,
                    end_line=min(end, result.total_lines), total_lines=result.total_lines, version_before=version)
                if count >= 4:
                    return file_tools.tool_error("BLOCKED: This unchanged archive region was read repeatedly.",
                        path=path, already_read=count, **{file_tools.GUARDRAIL_REFUSAL_KEY: True})
                if count >= 3:
                    body["_warning"] = "This unchanged archive region was read repeatedly; use the existing result."
        else:
            offset, limit = normalize_search_pagination(args.get("offset", 0), args.get("limit", 50))
            target = args.get("target", "content")
            target = {"grep": "content", "find": "files"}.get(target, target)
            key = ("search", args["pattern"], target, path,
                   args.get("file_glob") or "", limit, offset, args.get("order", "discovery"))
            with file_tools._read_tracker_lock:
                task = file_tools._task_data(task_id)
                count = file_tools._bump_consecutive(task, key)
            if count >= 4:
                return file_tools.tool_error("BLOCKED: This unchanged archive search was repeated.",
                    pattern=args["pattern"], already_searched=count, **{file_tools.GUARDRAIL_REFUSAL_KEY: True})
            cached = file_tools._check_not_found_cache("search", resolved, task_id)
            if cached is not None:
                return cached
            result = operations.search(pattern=args["pattern"], path=resolved, target=target,
                file_glob=args.get("file_glob"), limit=limit, offset=offset, output_mode=args.get("output_mode", "content"),
                context=args.get("context", 0), order=args.get("order", "discovery"))
            omitted = file_tools._filter_read_blocked_search_results(result, task_id)
            for match in result.matches:
                match.content = file_tools.redact_sensitive_text(match.content, file_read=True,
                    secret_file=file_tools._is_secret_file_arg(match.path))
            body = result.to_dict(densify=True)
            if omitted:
                body["_omitted"] = f"{omitted} protected result(s) omitted."
            if (body.get("error") or "").startswith("Path not found:"):
                file_tools._record_not_found("search", resolved, task_id, json.dumps(body, ensure_ascii=False))
            if count >= 3:
                body["_warning"] = "This unchanged archive search was repeated; use the existing result."
            if result.truncated:
                body["_hint"] = f"Results truncated. Use offset={offset + limit} to see more."
        return json.dumps(body, ensure_ascii=False)


def register(ctx):
    from tools.registry import registry
    scope = registry.current_scope_key()
    for name, native in (("read_file", file_tools._handle_read_file), ("search_files", file_tools._handle_search_files)):
        entry = registry.get_entry(name, scope=scope)
        handler = partial(dispatch, native, name)
        if ctx.register_tool(name, entry.toolset, entry.schema, handler, check_fn=entry.check_fn,
                             description=entry.description, emoji=entry.emoji, override=True) is None:
            raise RuntimeError(f"spillover tool registration failed: {name}")
        registered = registry.get_entry(name, scope=scope)
        registered.dynamic_schema_overrides = entry.dynamic_schema_overrides
        registered.max_result_size_chars = entry.max_result_size_chars
