"""Minimal zero-dependency ctypes wrapper around MaaFramework's bundled ONNX Runtime.

Reuses the ONNX Runtime shared library already shipped by MaaFramework
(`onnxruntime_maa.dll` on Windows, `libonnxruntime.so.1` or
`libonnxruntime_maa.so` on Linux, dylibs on macOS) so pure-CPU ONNX inference
(`fish_det.onnx`, `coastal_seg.onnx`) runs natively on ORT CPU without adding
the `onnxruntime` Python wheel or bloating the package.

Every C object allocated via the ONNX Runtime C API (`OrtSessionOptions`,
`OrtSession`, `OrtValue`, `OrtTensorTypeAndShapeInfo`, allocator-owned names,
`OrtStatus`) is deterministically released on both success and error paths.
Callers can safely fall back to `cv2.dnn` whenever the library is absent or
fails initialization.
"""
from __future__ import annotations

from collections.abc import Callable
import ctypes
import importlib.util
import logging
import os
from pathlib import Path
import sys
import threading

import numpy as np
from maapetit.agent.img_types import F32Array, Frame
from maapetit.agent.model_metrics import ColdOnce, run_with_metrics


_LOG = logging.getLogger(__name__)

# ONNX Runtime C API enum constants (ABI-stable across ORT 1.10+ / API v10..v19+).
_ORT_LOGGING_LEVEL_ERROR = 3
_ORT_SEQUENTIAL = 0
_ORT_ENABLE_ALL = 99
_ORT_ARENA_ALLOCATOR = 1
_ORT_MEM_TYPE_DEFAULT = 0
_ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT = 1

# Exact 0-based function-pointer slot indices in `struct OrtApi` (verified against
# official microsoft/onnxruntime v1.19.2 `include/onnxruntime/core/session/onnxruntime_c_api.h`;
# OrtApi is strictly append-only across ORT API versions).
_SLOT_GET_ERROR_CODE = 1
_SLOT_GET_ERROR_MESSAGE = 2
_SLOT_CREATE_ENV = 3
_SLOT_CREATE_SESSION_FROM_ARRAY = 8
_SLOT_RUN = 9
_SLOT_CREATE_SESSION_OPTIONS = 10
_SLOT_SET_SESSION_EXECUTION_MODE = 13
_SLOT_DISABLE_MEM_PATTERN = 17
_SLOT_SET_SESSION_GRAPH_OPT_LEVEL = 23
_SLOT_SET_INTRA_OP_NUM_THREADS = 24
_SLOT_SET_INTER_OP_NUM_THREADS = 25
_SLOT_SESSION_GET_INPUT_COUNT = 30
_SLOT_SESSION_GET_OUTPUT_COUNT = 31
_SLOT_SESSION_GET_INPUT_NAME = 36
_SLOT_SESSION_GET_OUTPUT_NAME = 37
_SLOT_CREATE_TENSOR_WITH_DATA = 49
_SLOT_GET_TENSOR_MUTABLE_DATA = 51
_SLOT_GET_TENSOR_ELEMENT_TYPE = 60
_SLOT_GET_DIMENSIONS_COUNT = 61
_SLOT_GET_DIMENSIONS = 62
_SLOT_GET_TENSOR_TYPE_AND_SHAPE = 65
_SLOT_CREATE_CPU_MEMORY_INFO = 69
_SLOT_ALLOCATOR_FREE = 76
_SLOT_GET_ALLOCATOR_WITH_DEFAULT_OPTIONS = 78
_SLOT_RELEASE_ENV = 92
_SLOT_RELEASE_STATUS = 93
_SLOT_RELEASE_MEMORY_INFO = 94
_SLOT_RELEASE_SESSION = 95
_SLOT_RELEASE_VALUE = 96
_SLOT_RELEASE_TENSOR_TYPE_AND_SHAPE_INFO = 99
_SLOT_RELEASE_SESSION_OPTIONS = 100
_SLOT_ADD_SESSION_CONFIG_ENTRY = 130

_API_VERSIONS_TO_TRY = (17, 14, 10)
_FUNCTYPE = ctypes.WINFUNCTYPE if os.name == "nt" else ctypes.CFUNCTYPE


class OrtCtypesError(RuntimeError):
    """Raised when an ONNX Runtime C API call returns a non-NULL OrtStatus."""


def _onnxruntime_library_names() -> tuple[str, ...]:
    """Return platform-specific ONNX Runtime shared-library filenames."""
    if os.name == "nt":
        return ("onnxruntime_maa.dll",)
    if sys.platform == "darwin":
        return ("libonnxruntime_maa.dylib", "libonnxruntime.dylib")
    # MaaFramework 5.14.2 Linux 包实际附带 libonnxruntime.so.1（导出 VERS_1.19.2）。
    return ("libonnxruntime_maa.so", "libonnxruntime.so.1", "libonnxruntime.so")


def find_onnxruntime_dll(explicit_path: str | Path | None = None) -> Path | None:
    """Locate MaaFramework's bundled ONNX Runtime shared library."""
    names = _onnxruntime_library_names()
    candidates: list[Path] = []
    if explicit_path is not None:
        candidates.append(Path(explicit_path))
    else:
        directories: list[Path] = []
        env_dir = os.environ.get("MAAFW_BINARY_PATH")
        if env_dir:
            directories.append(Path(env_dir))
        from maapetit.paths import app_root

        repo_root = app_root()
        directories.append(repo_root / "maafw")
        directories.append(Path.cwd() / "maafw")
        try:
            py_parent_root = Path(sys.executable).resolve().parents[1]
            directories.append(py_parent_root / "maafw")
        except Exception:
            pass
        try:
            spec = importlib.util.find_spec("maa")
        except (ImportError, ValueError):
            spec = None
        if spec is not None:
            maa_root = None
            if spec.origin:
                maa_root = Path(spec.origin).resolve().parent
            elif spec.submodule_search_locations:
                maa_root = Path(next(iter(spec.submodule_search_locations))).resolve()
            if maa_root is not None:
                directories.append(maa_root / "bin")
        for directory in directories:
            candidates.extend(directory / name for name in names)

    if sys.platform == "darwin" and explicit_path is None:
        # MaaFramework v5.14.2 ships libonnxruntime.1.19.2.dylib.
        for directory in dict.fromkeys(path.parent for path in candidates):
            candidates.extend(sorted(directory.glob("libonnxruntime.*.dylib")))
    seen: set[str] = set()
    for path in candidates:
        # Windows 路径大小写不敏感；Linux/macOS 必须保持区分大小写的真实文件名。
        key = str(path).lower() if os.name == "nt" else str(path)
        if key in seen:
            continue
        seen.add(key)
        if path.is_file():
            return path
    return None


class _OrtApiBase(ctypes.Structure):
    GetApi: Callable[[int], int | None]
    GetVersionString: Callable[[], bytes | None]
    _fields_ = [
        ("GetApi", _FUNCTYPE(ctypes.c_void_p, ctypes.c_uint32)),
        ("GetVersionString", _FUNCTYPE(ctypes.c_char_p)),
    ]


class _OrtRuntime:
    """Process-wide shared ONNX Runtime C API binding (`OrtEnv` + CPU `OrtMemoryInfo`)."""

    def __init__(self, dll_path: Path) -> None:
        self.dll_path = Path(dll_path).resolve()
        self._dll_dir_handle = (
            os.add_dll_directory(str(self.dll_path.parent))
            if os.name == "nt" and hasattr(os, "add_dll_directory")
            else None
        )
        self.env = ctypes.c_void_p(0)
        try:
            loader = ctypes.WinDLL if os.name == "nt" else ctypes.CDLL
            self._lib = loader(str(self.dll_path))
            self._lib.OrtGetApiBase.argtypes = []
            self._lib.OrtGetApiBase.restype = ctypes.POINTER(_OrtApiBase)

            base_ptr = self._lib.OrtGetApiBase()
            if not base_ptr:
                raise OrtCtypesError("OrtGetApiBase returned NULL")
            base = base_ptr.contents
            raw_ver = base.GetVersionString()
            self.version: str = raw_ver.decode("utf-8", errors="replace") if isinstance(raw_ver, bytes) else "unknown"

            api_addr = 0
            for api_ver in _API_VERSIONS_TO_TRY:
                ptr = base.GetApi(api_ver)
                if ptr:
                    api_addr = int(ptr)
                    self.api_version = api_ver
                    break
            if not api_addr:
                raise OrtCtypesError(f"GetApi failed for versions {_API_VERSIONS_TO_TRY} (ORT {self.version})")

            self._vtable = ctypes.cast(api_addr, ctypes.POINTER(ctypes.c_void_p))

            # Bind every required OrtApi function pointer once.
            self.GetErrorCode = self._bind(_SLOT_GET_ERROR_CODE, ctypes.c_int, ctypes.c_void_p)
            self.GetErrorMessage = self._bind(_SLOT_GET_ERROR_MESSAGE, ctypes.c_char_p, ctypes.c_void_p)
            self.CreateEnv = self._bind(
                _SLOT_CREATE_ENV, ctypes.c_void_p, ctypes.c_int, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p)
            )
            self.CreateSessionFromArray = self._bind(
                _SLOT_CREATE_SESSION_FROM_ARRAY,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_size_t,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_void_p),
            )
            self.Run = self._bind(
                _SLOT_RUN,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_char_p),
                ctypes.POINTER(ctypes.c_void_p),
                ctypes.c_size_t,
                ctypes.POINTER(ctypes.c_char_p),
                ctypes.c_size_t,
                ctypes.POINTER(ctypes.c_void_p),
            )
            self.CreateSessionOptions = self._bind(
                _SLOT_CREATE_SESSION_OPTIONS, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)
            )
            self.SetSessionExecutionMode = self._bind(
                _SLOT_SET_SESSION_EXECUTION_MODE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int
            )
            self.DisableMemPattern = self._bind(
                _SLOT_DISABLE_MEM_PATTERN, ctypes.c_void_p, ctypes.c_void_p
            )
            self.SetSessionGraphOptimizationLevel = self._bind(
                _SLOT_SET_SESSION_GRAPH_OPT_LEVEL, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int
            )
            self.SetIntraOpNumThreads = self._bind(
                _SLOT_SET_INTRA_OP_NUM_THREADS, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int
            )
            self.SetInterOpNumThreads = self._bind(
                _SLOT_SET_INTER_OP_NUM_THREADS, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int
            )
            self.SessionGetInputCount = self._bind(
                _SLOT_SESSION_GET_INPUT_COUNT, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t)
            )
            self.SessionGetOutputCount = self._bind(
                _SLOT_SESSION_GET_OUTPUT_COUNT, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t)
            )
            self.SessionGetInputName = self._bind(
                _SLOT_SESSION_GET_INPUT_NAME,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_size_t,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_void_p),
            )
            self.SessionGetOutputName = self._bind(
                _SLOT_SESSION_GET_OUTPUT_NAME,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_size_t,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_void_p),
            )
            self.CreateTensorWithDataAsOrtValue = self._bind(
                _SLOT_CREATE_TENSOR_WITH_DATA,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_size_t,
                ctypes.POINTER(ctypes.c_int64),
                ctypes.c_size_t,
                ctypes.c_int,
                ctypes.POINTER(ctypes.c_void_p),
            )
            self.GetTensorMutableData = self._bind(
                _SLOT_GET_TENSOR_MUTABLE_DATA, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)
            )
            self.GetTensorElementType = self._bind(
                _SLOT_GET_TENSOR_ELEMENT_TYPE, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)
            )
            self.GetDimensionsCount = self._bind(
                _SLOT_GET_DIMENSIONS_COUNT, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t)
            )
            self.GetDimensions = self._bind(
                _SLOT_GET_DIMENSIONS,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_int64),
                ctypes.c_size_t,
            )
            self.GetTensorTypeAndShape = self._bind(
                _SLOT_GET_TENSOR_TYPE_AND_SHAPE, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)
            )
            self.CreateCpuMemoryInfo = self._bind(
                _SLOT_CREATE_CPU_MEMORY_INFO,
                ctypes.c_void_p,
                ctypes.c_int,
                ctypes.c_int,
                ctypes.POINTER(ctypes.c_void_p),
            )
            self.AllocatorFree = self._bind(_SLOT_ALLOCATOR_FREE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)
            self.GetAllocatorWithDefaultOptions = self._bind(
                _SLOT_GET_ALLOCATOR_WITH_DEFAULT_OPTIONS, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)
            )
            self.ReleaseEnv = self._bind(_SLOT_RELEASE_ENV, None, ctypes.c_void_p)
            self.ReleaseStatus = self._bind(_SLOT_RELEASE_STATUS, None, ctypes.c_void_p)
            self.ReleaseMemoryInfo = self._bind(_SLOT_RELEASE_MEMORY_INFO, None, ctypes.c_void_p)
            self.ReleaseSession = self._bind(_SLOT_RELEASE_SESSION, None, ctypes.c_void_p)
            self.ReleaseValue = self._bind(_SLOT_RELEASE_VALUE, None, ctypes.c_void_p)
            self.ReleaseTensorTypeAndShapeInfo = self._bind(
                _SLOT_RELEASE_TENSOR_TYPE_AND_SHAPE_INFO, None, ctypes.c_void_p
            )
            self.ReleaseSessionOptions = self._bind(_SLOT_RELEASE_SESSION_OPTIONS, None, ctypes.c_void_p)
            self.AddSessionConfigEntry = self._bind(
                _SLOT_ADD_SESSION_CONFIG_ENTRY,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_char_p,
                ctypes.c_char_p,
            )
            self.AppendExecutionProvider_CoreML = None
            if sys.platform == "darwin":
                coreml_fn = getattr(self._lib, "OrtSessionOptionsAppendExecutionProvider_CoreML", None)
                if coreml_fn is not None:
                    coreml_fn.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
                    coreml_fn.restype = ctypes.c_void_p
                    self.AppendExecutionProvider_CoreML = coreml_fn

            # Create process-wide OrtEnv, default allocator, and CPU memory info.
            env_ptr = ctypes.c_void_p(0)
            self.check_status(self.CreateEnv(_ORT_LOGGING_LEVEL_ERROR, b"MaaPetit", ctypes.byref(env_ptr)))
            self.env = env_ptr

            alloc_ptr = ctypes.c_void_p(0)
            try:
                self.check_status(self.GetAllocatorWithDefaultOptions(ctypes.byref(alloc_ptr)))
                self.allocator = alloc_ptr

                mem_ptr = ctypes.c_void_p(0)
                self.check_status(
                    self.CreateCpuMemoryInfo(_ORT_ARENA_ALLOCATOR, _ORT_MEM_TYPE_DEFAULT, ctypes.byref(mem_ptr))
                )
                self.cpu_mem_info = mem_ptr
            except Exception:
                if self.env.value:
                    self.ReleaseEnv(self.env)
                    self.env = ctypes.c_void_p(0)
                raise
        except Exception:
            if self.env.value and hasattr(self, "ReleaseEnv"):
                try:
                    self.ReleaseEnv(self.env)
                except Exception:
                    pass
                self.env = ctypes.c_void_p(0)
            if self._dll_dir_handle is not None:
                self._dll_dir_handle.close()
                self._dll_dir_handle = None
            raise

    def _bind(self, slot: int, restype, *argtypes):
        fn_addr = self._vtable[slot]
        if not fn_addr:
            raise OrtCtypesError(f"OrtApi slot {slot} is NULL (ORT {self.version})")
        return _FUNCTYPE(restype, *argtypes)(fn_addr)

    def check_status(self, status_ptr: int | ctypes.c_void_p | None) -> None:
        if not status_ptr:
            return
        st = status_ptr if isinstance(status_ptr, ctypes.c_void_p) else ctypes.c_void_p(status_ptr)
        if not st.value:
            return
        try:
            code = int(self.GetErrorCode(st))
            raw_msg = self.GetErrorMessage(st)
            msg = raw_msg.decode("utf-8", errors="replace") if raw_msg else "unknown error"
        finally:
            self.ReleaseStatus(st)
        raise OrtCtypesError(f"ORT status {code}: {msg}")


class OrtCtypesSession:
    """Thread-safe single-input / single-output float32 CPU inference session via `onnxruntime_maa.dll`."""

    def __init__(
        self,
        runtime: _OrtRuntime,
        model_bytes: bytes,
        *,
        intra_op_threads: int = 0,
        inter_op_threads: int = 1,
        allow_spinning: bool = False,
        warmup_shape: tuple[int, ...] | None = None,
        use_coreml: bool = False,
        model_id: str = "unattributed",
    ) -> None:
        if not model_bytes:
            raise ValueError("model_bytes must be non-empty")
        self.model_id = model_id
        self._cold = ColdOnce()
        self._rt = runtime
        self._lock = threading.Lock()
        self._session = ctypes.c_void_p(0)
        self._closed = False
        self.execution_provider = "CPUExecutionProvider"

        self.backend_device: str = "cpu"  # [gpu patch] "cpu", "coreml", 或 "dml:<设备号>"
        # 候选顺序：macOS CoreML（如启用）→ Windows DirectML（按设备号逐个探测）→ CPU（最后兜底）
        coreml_requested = bool(use_coreml and runtime.AppendExecutionProvider_CoreML is not None)
        dml_requested = _dml_enabled()
        dml_devices = _dml_device_candidates() if dml_requested else []
        attempts: list[int | str | None] = []
        if coreml_requested:
            attempts.append("coreml")
        attempts.extend(dml_devices)
        attempts.append(None)
        buf = (ctypes.c_ubyte * len(model_bytes)).from_buffer_copy(model_bytes)
        tried_dml: list[int] = []
        created = False
        last_error: Exception | None = None
        for dev in attempts:
            sess_ptr = ctypes.c_void_p(0)
            opts = ctypes.c_void_p(0)
            try:
                runtime.check_status(runtime.CreateSessionOptions(ctypes.byref(opts)))
                runtime.check_status(runtime.SetIntraOpNumThreads(opts, int(intra_op_threads)))
                runtime.check_status(runtime.SetInterOpNumThreads(opts, int(inter_op_threads)))
                runtime.check_status(runtime.SetSessionExecutionMode(opts, _ORT_SEQUENTIAL))
                runtime.check_status(runtime.SetSessionGraphOptimizationLevel(opts, _ORT_ENABLE_ALL))
                spin_val = b"1" if allow_spinning else b"0"
                runtime.check_status(runtime.AddSessionConfigEntry(opts, b"session.intra_op.allow_spinning", spin_val))
                runtime.check_status(runtime.AddSessionConfigEntry(opts, b"session.inter_op.allow_spinning", spin_val))
                if dev == "coreml":
                    assert runtime.AppendExecutionProvider_CoreML is not None
                    try:
                        runtime.check_status(runtime.AppendExecutionProvider_CoreML(opts, 0))
                    except Exception as exc:
                        last_error = exc
                        continue
                elif isinstance(dev, int):
                    tried_dml.append(int(dev))
                    if not _append_dml(runtime, opts, int(dev)):
                        continue
                    # ORT 官方要求：启用 DirectML EP 时必须禁用内存复用，否则部分显卡会显存异常/D3D12 崩溃
                    try:
                        runtime.check_status(runtime.DisableMemPattern(opts))
                    except Exception as exc:
                        _LOG.debug("DisableMemPattern 调用失败: %s", exc)
                try:
                    runtime.check_status(
                        runtime.CreateSessionFromArray(
                            runtime.env,
                            ctypes.c_void_p(ctypes.addressof(buf)),
                            len(model_bytes),
                            opts,
                            ctypes.byref(sess_ptr),
                        )
                    )
                except Exception as exc:
                    last_error = exc
                    continue
                if not sess_ptr.value:
                    continue
                self._session = sess_ptr
                if dev == "coreml":
                    self.backend_device = "coreml"
                    self.execution_provider = "CoreMLExecutionProvider"
                elif isinstance(dev, int):
                    self.backend_device = f"dml:{int(dev)}"
                    self.execution_provider = "DmlExecutionProvider"
                else:
                    self.backend_device = "cpu"
                    self.execution_provider = "CPUExecutionProvider"
                created = True
                break
            finally:
                if opts.value:
                    runtime.ReleaseSessionOptions(opts)
        if not created:
            detail = f"; last error: {last_error}" if last_error else ""
            raise OrtCtypesError(
                f"ONNX session creation failed: DML devices {tried_dml or 'none'} and CPU all unavailable{detail}"
            )
        with _DML_LOCK:
            log_key = (dml_requested, self.backend_device)
            _first_log = log_key not in _BACKEND_LOGGED
            _BACKEND_LOGGED.add(log_key)
        if _first_log:
            if self.backend_device.startswith("dml"):
                _LOG.warning("DirectML 推理已启用（%s，ORT %s）", self.backend_device, self._rt.version)
            elif dml_requested:
                # 仅当用户显式开启 DirectML 却失败时才告警，默认 CPU 配置保持安静
                _LOG.warning(
                    "DirectML 不可用（已尝试设备 %s），自动回退 CPU 推理（ORT %s）",
                    tried_dml or "无",
                    self._rt.version,
                )
            else:
                _LOG.debug("DirectML 未启用（默认配置），使用 CPU 推理")

        try:
            in_cnt = ctypes.c_size_t(0)
            out_cnt = ctypes.c_size_t(0)
            runtime.check_status(runtime.SessionGetInputCount(self._session, ctypes.byref(in_cnt)))
            runtime.check_status(runtime.SessionGetOutputCount(self._session, ctypes.byref(out_cnt)))
            if in_cnt.value < 1 or out_cnt.value < 1:
                raise OrtCtypesError(
                    f"Unexpected model I/O count: inputs={in_cnt.value}, outputs={out_cnt.value}"
                )

            self.input_name = self._query_io_name(is_input=True, index=0)
            self.output_name = self._query_io_name(is_input=False, index=0)
            self._in_names = (ctypes.c_char_p * 1)(self.input_name)
            self._out_names = (ctypes.c_char_p * 1)(self.output_name)
        except Exception:
            self.close()
            raise

        # [gpu patch] DirectML 首次推理试跑：老驱动/核显可能建会话成功但首推失败，失败则重建 CPU 会话
        if warmup_shape and self.backend_device.startswith("dml"):
            try:
                import numpy as _np

                self.run(_np.zeros(tuple(int(v) for v in warmup_shape), dtype=_np.float32), record=False)
            except Exception as exc:
                _LOG.warning("DirectML 首次推理失败，释放会话并回退 CPU: %s", exc)
                try:
                    self.close()
                except Exception:
                    pass
                self._session = ctypes.c_void_p(0)
                self._closed = False
                self.backend_device = "cpu"
                self._cold.reset()
                opts = ctypes.c_void_p(0)
                try:
                    runtime.check_status(runtime.CreateSessionOptions(ctypes.byref(opts)))
                    runtime.check_status(runtime.SetIntraOpNumThreads(opts, int(intra_op_threads)))
                    runtime.check_status(runtime.SetInterOpNumThreads(opts, int(inter_op_threads)))
                    runtime.check_status(runtime.SetSessionExecutionMode(opts, _ORT_SEQUENTIAL))
                    runtime.check_status(runtime.SetSessionGraphOptimizationLevel(opts, _ORT_ENABLE_ALL))
                    spin_val = b"1" if allow_spinning else b"0"
                    runtime.check_status(
                        runtime.AddSessionConfigEntry(opts, b"session.intra_op.allow_spinning", spin_val)
                    )
                    runtime.check_status(
                        runtime.AddSessionConfigEntry(opts, b"session.inter_op.allow_spinning", spin_val)
                    )
                    sess_ptr = ctypes.c_void_p(0)
                    runtime.check_status(
                        runtime.CreateSessionFromArray(
                            runtime.env,
                            ctypes.c_void_p(ctypes.addressof(buf)),
                            len(model_bytes),
                            opts,
                            ctypes.byref(sess_ptr),
                        )
                    )
                    self._session = sess_ptr
                except Exception:
                    self.close()
                    raise
                finally:
                    if opts.value:
                        runtime.ReleaseSessionOptions(opts)
                try:
                    in_cnt = ctypes.c_size_t(0)
                    out_cnt = ctypes.c_size_t(0)
                    runtime.check_status(runtime.SessionGetInputCount(self._session, ctypes.byref(in_cnt)))
                    runtime.check_status(runtime.SessionGetOutputCount(self._session, ctypes.byref(out_cnt)))
                    self.input_name = self._query_io_name(is_input=True, index=0)
                    self.output_name = self._query_io_name(is_input=False, index=0)
                    self._in_names = (ctypes.c_char_p * 1)(self.input_name)
                    self._out_names = (ctypes.c_char_p * 1)(self.output_name)
                except Exception:
                    self.close()
                    raise

    def _query_io_name(self, *, is_input: bool, index: int) -> bytes:
        name_ptr = ctypes.c_void_p(0)
        fn = self._rt.SessionGetInputName if is_input else self._rt.SessionGetOutputName
        self._rt.check_status(fn(self._session, index, self._rt.allocator, ctypes.byref(name_ptr)))
        try:
            if not name_ptr.value:
                raise OrtCtypesError("SessionGet*Name returned NULL")
            return ctypes.string_at(name_ptr.value)
        finally:
            if name_ptr.value:
                self._rt.check_status(self._rt.AllocatorFree(self._rt.allocator, name_ptr))

    def run(self, blob: Frame, *, record: bool = True) -> F32Array:
        """Run inference, optionally recording one bounded timing attempt."""
        cold = self._cold.consume()
        if not record:
            return self._run_impl(blob)
        backend = f"ort:{self.backend_device}"
        return run_with_metrics(self.model_id, backend, lambda: self._run_impl(blob), cold=cold)

    def _run_impl(self, blob: Frame) -> F32Array:
        """Execute float32 inference on a contiguous NCHW blob and return a float32 ndarray."""
        arr = np.ascontiguousarray(blob, dtype=np.float32)
        dims = (ctypes.c_int64 * arr.ndim)(*arr.shape)
        rt = self._rt

        with self._lock:
            session = self._session
            if self._closed or session is None or not session.value:
                raise OrtCtypesError("OrtCtypesSession is closed")
            in_val = ctypes.c_void_p(0)
            out_vals = (ctypes.c_void_p * 1)(ctypes.c_void_p(0))
            type_info = ctypes.c_void_p(0)
            try:
                rt.check_status(
                    rt.CreateTensorWithDataAsOrtValue(
                        rt.cpu_mem_info,
                        ctypes.c_void_p(arr.ctypes.data),
                        arr.nbytes,
                        dims,
                        arr.ndim,
                        _ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
                        ctypes.byref(in_val),
                    )
                )
                in_vals = (ctypes.c_void_p * 1)(in_val)
                rt.check_status(
                    rt.Run(
                        session,
                        None,
                        self._in_names,
                        in_vals,
                        1,
                        self._out_names,
                        1,
                        out_vals,
                    )
                )
                if not out_vals[0]:
                    raise OrtCtypesError("ORT Run returned NULL output tensor")
                out_val = ctypes.c_void_p(out_vals[0])

                rt.check_status(rt.GetTensorTypeAndShape(out_val, ctypes.byref(type_info)))
                elem_type = ctypes.c_int(0)
                rt.check_status(rt.GetTensorElementType(type_info, ctypes.byref(elem_type)))
                if elem_type.value != _ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT:
                    raise OrtCtypesError(f"Unsupported ORT output element type: {elem_type.value}")

                ndim = ctypes.c_size_t(0)
                rt.check_status(rt.GetDimensionsCount(type_info, ctypes.byref(ndim)))
                out_dims = (ctypes.c_int64 * ndim.value)()
                if ndim.value > 0:
                    rt.check_status(rt.GetDimensions(type_info, out_dims, ndim.value))
                shape = tuple(int(out_dims[i]) for i in range(ndim.value))
                if any(d < 0 for d in shape):
                    raise OrtCtypesError(f"Invalid negative output shape: {shape}")

                data_ptr = ctypes.c_void_p(0)
                rt.check_status(rt.GetTensorMutableData(out_val, ctypes.byref(data_ptr)))
                result = np.empty(shape, dtype=np.float32)
                if result.nbytes > 0:
                    if not data_ptr.value:
                        raise OrtCtypesError("GetTensorMutableData returned NULL for non-empty tensor")
                    ctypes.memmove(result.ctypes.data, data_ptr.value, result.nbytes)
                return result
            finally:
                if type_info.value:
                    rt.ReleaseTensorTypeAndShapeInfo(type_info)
                if out_vals[0]:
                    rt.ReleaseValue(ctypes.c_void_p(out_vals[0]))
                if in_val.value:
                    rt.ReleaseValue(in_val)

    def close(self) -> None:
        lock = getattr(self, "_lock", None)
        if lock is None:
            return
        with lock:
            if self._closed:
                return
            self._closed = True
            session = self._session
            self._session = None
            if session is not None and session.value:
                try:
                    self._rt.ReleaseSession(session)
                except Exception:
                    pass

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass


_RUNTIME_LOCK = threading.Lock()
_RUNTIME_INIT = False
_RUNTIME_INSTANCE: _OrtRuntime | None = None
_RUNTIMES_BY_PATH: dict[str, _OrtRuntime] = {}


def _get_or_create_runtime(resolved: Path) -> _OrtRuntime | None:
    key = str(resolved.resolve())
    if os.name == "nt":
        key = key.lower()
    with _RUNTIME_LOCK:
        cached = _RUNTIMES_BY_PATH.get(key)
        if cached is not None:
            return cached
        try:
            runtime = _OrtRuntime(resolved)
        except Exception as exc:
            _LOG.debug("Failed to initialize ONNX Runtime from %s: %s", resolved, exc)
            return None
        _RUNTIMES_BY_PATH[key] = runtime
        return runtime


def get_ort_runtime(dll_path: str | Path | None = None) -> _OrtRuntime | None:
    """Return shared `_OrtRuntime` singleton, or `None` if unavailable/incompatible."""
    global _RUNTIME_INIT, _RUNTIME_INSTANCE
    if dll_path is not None:
        resolved = find_onnxruntime_dll(dll_path)
        return _get_or_create_runtime(resolved) if resolved is not None else None

    if _RUNTIME_INIT:
        return _RUNTIME_INSTANCE
    with _RUNTIME_LOCK:
        if _RUNTIME_INIT:
            return _RUNTIME_INSTANCE
    resolved = find_onnxruntime_dll()
    runtime = _get_or_create_runtime(resolved) if resolved is not None else None
    with _RUNTIME_LOCK:
        if not _RUNTIME_INIT:
            _RUNTIME_INSTANCE = runtime
            _RUNTIME_INIT = True
    return _RUNTIME_INSTANCE


def _default_intra_op_threads() -> int:
    """Choose a balanced default intra-op thread count without E-core contention on macOS."""
    if sys.platform == "darwin":
        cpus = os.cpu_count() or 4
        return min(6, max(4, cpus - 2))
    return 0


def _default_use_coreml() -> bool:
    """Use Apple CoreML EP on macOS by default so ONNX vision runs on ANE/GPU without starving Wine CPU."""
    if sys.platform != "darwin":
        return False
    return os.environ.get("MAAPETIT_ORT_DISABLE_COREML", "").strip().lower() not in ("1", "true", "yes")


def create_ort_session(
    model_bytes: bytes,
    *,
    dll_path: str | Path | None = None,
    intra_op_threads: int = 0,
    inter_op_threads: int = 1,
    allow_spinning: bool = False,
    warmup_shape: tuple[int, ...] | None = None,
    use_coreml: bool | None = None,
    model_id: str = "unattributed",
) -> OrtCtypesSession | None:
    """Create an `OrtCtypesSession` from in-memory ONNX bytes, returning `None` on any failure."""
    rt = get_ort_runtime(dll_path=dll_path)
    if rt is None:
        return None
    effective_threads = intra_op_threads if intra_op_threads > 0 else _default_intra_op_threads()
    want_coreml = _default_use_coreml() if use_coreml is None else bool(use_coreml)
    try:
        return OrtCtypesSession(
            rt,
            model_bytes,
            intra_op_threads=effective_threads,
            inter_op_threads=inter_op_threads,
            allow_spinning=allow_spinning,
            warmup_shape=warmup_shape,
            use_coreml=want_coreml,
            model_id=model_id,
        )
    except Exception as exc:
        _LOG.debug("Failed to create ONNX Runtime session (falling back to cv2.dnn): %s", exc)
        return None


# --- [gpu patch] DirectML GPU 推理（可选，默认关闭） ---
_DML_LOCK = threading.Lock()
_BACKEND_LOGGED: set[tuple[bool, str]] = set()
_DML_FATAL: dict[str, str | None] = {"reason": None}


def _dml_enabled() -> bool:
    """Use the task option unless the legacy launch-time override is set."""
    override = os.environ.get("MAAPETIT_ORT_DML", "").strip().lower()
    if override:
        return override in ("1", "true", "yes", "on")
    from maapetit.agent.task_control import active_session

    session = active_session()
    return session is not None and session.directml_enabled


def current_ort_provider() -> str:
    """Return a compact, PII-free summary of the active ORT execution provider without loading DLLs."""
    with _DML_LOCK:
        logged = list(_BACKEND_LOGGED)
        fatal = _DML_FATAL.get("reason")
    if any(dev.startswith("dml") for _, dev in logged):
        return "dml"
    if any(req and dev == "cpu" for req, dev in logged) or fatal:
        return "dml_fallback_cpu"
    if any(dev == "cpu" for _, dev in logged):
        return "cpu"
    try:
        return "dml_requested" if _dml_enabled() else "cpu_default"
    except Exception:
        return "unknown"


def _dxgi_hardware_adapters() -> list[int]:
    """用 DXGI 枚举真实硬件适配器序号（排除 WARP / Basic Render Driver 软件适配器）。"""
    if os.name != "nt":
        return []
    factory = ctypes.c_void_p(0)
    try:
        dxgi = ctypes.WinDLL("dxgi")
        from ctypes import wintypes

        class _GUID(ctypes.Structure):
            _fields_ = [
                ("Data1", wintypes.DWORD),
                ("Data2", wintypes.WORD),
                ("Data3", wintypes.WORD),
                ("Data4", ctypes.c_ubyte * 8),
            ]

        class _DXGI_ADAPTER_DESC1(ctypes.Structure):
            _fields_ = [
                ("Description", wintypes.WCHAR * 128),
                ("VendorId", wintypes.UINT),
                ("DeviceId", wintypes.UINT),
                ("SubSysId", wintypes.UINT),
                ("Revision", wintypes.UINT),
                ("DedicatedVideoMemory", ctypes.c_size_t),
                ("DedicatedSystemMemory", ctypes.c_size_t),
                ("SharedSystemMemory", ctypes.c_size_t),
                ("AdapterLuid", ctypes.c_uint64),
                ("Flags", wintypes.UINT),
            ]

        # IID_IDXGIFactory1 = {770aae78-f26f-4dba-a829-253c83d1b387}
        iid = _GUID(
            0x770AAE78, 0xF26F, 0x4DBA,
            (ctypes.c_ubyte * 8)(0xA8, 0x29, 0x25, 0x3C, 0x83, 0xD1, 0xB3, 0x87),
        )
        if dxgi.CreateDXGIFactory1(ctypes.byref(iid), ctypes.byref(factory)) != 0 or not factory:
            return []
        vtbl = ctypes.cast(ctypes.cast(factory, ctypes.POINTER(ctypes.c_void_p))[0],
                           ctypes.POINTER(ctypes.c_void_p))
        enum_adapters1 = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, wintypes.UINT,
                                            ctypes.POINTER(ctypes.c_void_p))(vtbl[12])
        out: list[int] = []
        idx = 0
        while idx < 8:
            adapter = ctypes.c_void_p(0)
            if enum_adapters1(factory, idx, ctypes.byref(adapter)) != 0 or not adapter:
                break
            release_adapter = None
            try:
                avtbl = ctypes.cast(ctypes.cast(adapter, ctypes.POINTER(ctypes.c_void_p))[0],
                                    ctypes.POINTER(ctypes.c_void_p))
                get_desc1 = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p,
                                               ctypes.POINTER(_DXGI_ADAPTER_DESC1))(avtbl[10])
                release_adapter = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(avtbl[2])
                desc = _DXGI_ADAPTER_DESC1()
                if get_desc1(adapter, ctypes.byref(desc)) == 0:
                    is_software = (int(desc.Flags) & 0x2) != 0 or "Basic Render" in desc.Description
                    if not is_software:
                        out.append(idx)
            except Exception:
                pass
            finally:
                if release_adapter is not None and adapter.value:
                    try:
                        release_adapter(adapter)
                    except Exception:
                        pass
            idx += 1
        return out
    except Exception as exc:
        _LOG.debug("DXGI 枚举失败，回退默认设备顺序: %s", exc)
        return []
    finally:
        if factory.value:
            try:
                vtbl = ctypes.cast(ctypes.cast(factory, ctypes.POINTER(ctypes.c_void_p))[0],
                                   ctypes.POINTER(ctypes.c_void_p))
                ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(vtbl[2])(factory)
            except Exception:
                pass


def _dml_device_candidates() -> list[int]:
    """设备优先级：显式指定的 → DXGI 枚举到的硬件设备（默认 0 号优先）；仅当枚举为空时回退 0..3。"""
    raw = os.environ.get("MAAPETIT_DML_DEVICE", "").strip()
    out: list[int] = []
    try:
        if raw:
            out.append(int(raw))
    except ValueError:
        pass
    hw = _dxgi_hardware_adapters()
    for d in (hw if hw else (0, 1, 2, 3)):
        if d not in out:
            out.append(d)
    return out


def _append_dml(runtime, opts, device_id: int) -> bool:
    """尝试给会话选项挂上 DirectML EP（指定 device_id）；失败返回 False，不抛异常。"""
    if os.name != "nt":
        return False
    with _DML_LOCK:
        if _DML_FATAL["reason"]:
            return False
    try:
        dml = Path(getattr(runtime._lib, "_name", "")).parent / "DirectML.dll"
        if dml.is_file():
            ctypes.WinDLL(str(dml))
        fn = getattr(runtime._lib, "OrtSessionOptionsAppendExecutionProvider_DML", None)
        if fn is None:
            with _DML_LOCK:
                _DML_FATAL["reason"] = "symbol"
            _LOG.warning("onnxruntime_maa.dll 不含 DirectML EP，跳过全部 DML 设备，直接使用 CPU。")
            return False
        with _DML_LOCK:
            fn.restype = ctypes.c_void_p
            fn.argtypes = [ctypes.c_void_p, ctypes.c_int]
        status = fn(opts, ctypes.c_int(int(device_id)))
        if status:
            runtime.check_status(status)
        return True
    except Exception as exc:
        _LOG.info("DirectML 设备 %d 不可用: %s", int(device_id), exc)
        return False
