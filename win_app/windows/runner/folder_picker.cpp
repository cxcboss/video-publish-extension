#include <windows.h>
#include <shobjidl.h>
#include <shlobj.h>
#include <wrl/client.h>

#include <string>

// Use the native Explorer folder picker, without a console window or a shell.
static int PickFolder(bool check_only) {
  Microsoft::WRL::ComPtr<IFileOpenDialog> dialog;
  HRESULT result = CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                                    IID_PPV_ARGS(&dialog));
  if (FAILED(result)) return 1;
  FILEOPENDIALOGOPTIONS options;
  if (FAILED(dialog->GetOptions(&options)) ||
      FAILED(dialog->SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM |
                                FOS_PATHMUSTEXIST | FOS_DONTADDTORECENT))) return 1;
  dialog->SetTitle(L"选择视频文件夹");
  if (check_only) return 0;

  result = dialog->Show(nullptr);
  if (result == HRESULT_FROM_WIN32(ERROR_CANCELLED)) return 0;
  if (FAILED(result)) return 1;

  Microsoft::WRL::ComPtr<IShellItem> item;
  PWSTR path = nullptr;
  if (FAILED(dialog->GetResult(&item)) ||
      FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &path))) return 1;

  const int size = WideCharToMultiByte(CP_UTF8, 0, path, -1, nullptr, 0, nullptr, nullptr);
  std::string utf8(size, '\0');
  const int written = WideCharToMultiByte(CP_UTF8, 0, path, -1, utf8.data(), size, nullptr, nullptr);
  CoTaskMemFree(path);
  if (written <= 1) return 1;
  DWORD count = 0;
  const DWORD length = static_cast<DWORD>(written - 1);
  return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), utf8.data(), length, &count, nullptr)
             && count == length ? 0 : 1;
}

// Use the Explorer recycle operation only for regular files on local fixed disks.
static int RecycleVideo(const wchar_t* file) {
  std::wstring name(file);
  if (name.size() < 4 || name[1] != L':' || name[2] != L'\\' ||
      GetDriveTypeW(name.substr(0, 3).c_str()) != DRIVE_FIXED) return 1;
  const auto attrs = GetFileAttributesW(file);
  if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) return 1;
  Microsoft::WRL::ComPtr<IShellItem> item;
  Microsoft::WRL::ComPtr<IFileOperation> operation;
  if (FAILED(SHCreateItemFromParsingName(file, nullptr, IID_PPV_ARGS(&item))) ||
      FAILED(CoCreateInstance(CLSID_FileOperation, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&operation)))) return 1;
  const DWORD flags = FOFX_RECYCLEONDELETE | FOFX_ADDUNDORECORD | FOF_WANTNUKEWARNING |
                      FOF_NOERRORUI | FOFX_EARLYFAILURE | FOF_SILENT;
  BOOL aborted = TRUE;
  if (FAILED(operation->SetOperationFlags(flags)) ||
      FAILED(operation->DeleteItem(item.Get(), nullptr)) ||
      FAILED(operation->PerformOperations()) ||
      FAILED(operation->GetAnyOperationsAborted(&aborted)) || aborted) return 1;
  return GetFileAttributesW(file) == INVALID_FILE_ATTRIBUTES ? 0 : 1;
}

int wmain(int argc, wchar_t** argv) {
  if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) return 1;
  int result = 1;
  if (argc == 3 && wcscmp(argv[1], L"--trash") == 0) result = RecycleVideo(argv[2]);
  else if (argc == 1 || (argc == 2 && wcscmp(argv[1], L"--check") == 0)) result = PickFolder(argc == 2);
  CoUninitialize();
  return result;
}
