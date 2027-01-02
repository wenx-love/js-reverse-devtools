"""本地项目文件保护。版本检查和文件写入均不导入项目代码。"""
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import tempfile


from collector_data.settings import ConfigError, SCHEMA_VERSION, read_config_bytes, validate_config
from collector_data.writers.atomic import when_released


class ProjectError(RuntimeError):
    """可以直接显示的错误；不包含原始配置内容。"""


def _read_existing(path: Path) -> bytes | None:
    try:
        if path.is_symlink() or path.is_junction():
            raise ProjectError(f'{path.name} 是链接，已停止写入。')
        return path.read_bytes()
    except FileNotFoundError:
        return None
    except OSError:
        raise ProjectError(f'无法读取 {path.name}，请检查文件类型和权限。') from None


def validate_settings(values):
    try:
        validate_config(values)
    except ConfigError as exc:
        raise ProjectError(str(exc)) from None


def _replace_bytes(path: Path, data: bytes):
    # 同目录唯一临时文件；不清理其他进程的 .tmp，也不在磁盘上保留旧配置副本。
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.' + path.name + '.',
                                     suffix='.tmp', delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            stream.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        when_released(lambda: tmp.replace(path))
    finally:
        tmp.unlink(missing_ok=True)


def _encoded(text):
    return text.replace('\r\n', '\n').replace('\n', os.linesep).encode('utf-8')


def write_text_atomic(path, text):
    _replace_bytes(Path(path), _encoded(text))


@dataclass(frozen=True)
class SettingsSnapshot:
    path: Path
    original: bytes | None = field(repr=False)
    values: dict = field(repr=False)

    @classmethod
    def load(cls, path):
        path = Path(path)
        raw = _read_existing(path)
        if raw is None:
            return cls(path, None, {})
        try:
            values = read_config_bytes(raw)
        except ConfigError as exc:
            raise ProjectError(str(exc).replace('config.json', path.name)) from None
        return cls(path, raw, values)

    def save(self, updates: dict | None, companions=None, *, drop=(), remove=(), writer=write_text_atomic):
        """先校验，后替换。普通写入异常时只回滚本次已写入且未被别人改过的文件。
        drop：要从已有内容里去掉的项；remove：最后要删掉的文件。"""
        changes = dict(companions or {})
        if self.path in changes or any(not p.is_relative_to(self.path.parent) for p in (*changes, *remove)):
            raise ProjectError('关联文件必须在 config.json 所在目录里，且不能重复指定配置。')
        if updates is not None:
            values = {**{k: v for k, v in self.values.items() if k not in drop}, **updates}
            validate_settings(values)
            values['schemaVersion'] = SCHEMA_VERSION
            try:
                changes[self.path] = json.dumps(values, ensure_ascii=False, indent=2, allow_nan=False)
            except (ValueError, TypeError, RecursionError):
                raise ProjectError('config.json 含有不能保存的值。') from None
        changes.update(dict.fromkeys(remove))
        before = {p: _read_existing(p) for p in changes}
        if _read_existing(self.path) != self.original:
            raise ProjectError('config.json 在操作期间已被修改，请重新打开后再试。')
        written = []
        try:
            for path, text in changes.items():
                if _read_existing(path) != before[path]:
                    raise ProjectError(f'{path.name} 在写入前已被其他程序修改。')
                if text is None:
                    path.unlink(missing_ok=True)
                else:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    writer(path, text)
                written.append(path)
        except Exception:
            unrestored = []
            for prior in reversed(written):
                try:
                    wrote = changes[prior]
                    if _read_existing(prior) != (None if wrote is None else _encoded(wrote)):
                        unrestored.append(prior.name)
                    elif before[prior] is None:
                        prior.unlink(missing_ok=True)
                    else:
                        _replace_bytes(prior, before[prior])
                except (OSError, ProjectError):
                    unrestored.append(prior.name)
            detail = ('请检查未能恢复的文件：' + '、'.join(unrestored)) if unrestored else '本次更改未保留。'
            raise ProjectError(f'{path.name} 写入失败。{detail}') from None
