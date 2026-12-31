#include <windows.h>
#include <shobjidl.h>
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

int wmain(int argc, wchar_t** argv) {
  if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) return 1;
  const int result = PickFolder(argc == 2 && wcscmp(argv[1], L"--check") == 0);
  CoUninitialize();
  return result;
}
