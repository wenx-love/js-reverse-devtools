"""运行代码自己抛的错，和各类异常对应的状态码。"""


class CollectError(RuntimeError):
    """带状态码的失败原因：自检按 code 决定要不要重试、给什么提示，不用从日志里找字样。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def error_code(exc):
    """异常对应的状态码：自己抛的带 code；网络库的异常按类型归类；认不出返回空串。"""
    if isinstance(exc, CollectError):
        return exc.code
    name = type(exc).__name__.lower()
    if "ssl" in name or "certificate" in name:
        return "tls"
    if "timeout" in name or "connection" in name or "proxy" in name:
        return "network"
    return ""
