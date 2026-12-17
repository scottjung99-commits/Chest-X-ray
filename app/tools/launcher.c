#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <bcrypt.h>
#include <stdio.h>
#include <wchar.h>
#include <string.h>

#define ID_INSTALL 101
#define ID_RUN 102
#define ID_STOP 103
#define ID_SETTINGS 104
#define MSG_LOG (WM_APP+1)
#define MSG_DONE (WM_APP+2)
#define MSG_READY (WM_APP+3)
#define ACTION_INSTALL 1
#define ACTION_RUN 2
#define ACTION_STOP 3
#define ACTION_SETTINGS 4

static HWND mainWindow, logBox, statusLabel, buttons[4];
static HFONT normalFont, titleFont;
static WCHAR root[32768];
static BOOL running=FALSE, working=FALSE, closing=FALSE;
static const WCHAR *className=L"RayTalkDesktopLauncher1125";

static void join(WCHAR *out, const WCHAR *tail) { swprintf(out,32768,L"%ls\\%ls",root,tail); }
static BOOL exists(const WCHAR *path) { DWORD a=GetFileAttributesW(path); return a!=INVALID_FILE_ATTRIBUTES && !(a&FILE_ATTRIBUTE_DIRECTORY); }
static void logMessage(const WCHAR *value) {
    size_t n=wcslen(value)+1;
    WCHAR *copy=HeapAlloc(GetProcessHeap(),0,n*sizeof(WCHAR));
    if(copy) { memcpy(copy,value,n*sizeof(WCHAR)); PostMessageW(mainWindow,MSG_LOG,0,(LPARAM)copy); }
}
static void logUTF8(const char *line) {
    if(strstr(line,"RAYTALK_READY")) { PostMessageW(mainWindow,MSG_READY,0,0); return; }
    if(strstr(line,"RAYTALK_INSTALL_COMPLETE")) return;
    int count=MultiByteToWideChar(CP_UTF8,0,line,-1,NULL,0);
    WCHAR *value=HeapAlloc(GetProcessHeap(),0,(count+1)*sizeof(WCHAR));
    if(value) { MultiByteToWideChar(CP_UTF8,0,line,-1,value,count); logMessage(value); HeapFree(GetProcessHeap(),0,value); }
}
static void controls(void) {
    EnableWindow(buttons[0],!working&&!running);
    EnableWindow(buttons[1],!working&&!running);
    EnableWindow(buttons[2],running&&!working);
    EnableWindow(buttons[3],!working&&!running);
}
static DWORD process(const WCHAR *exe, const WCHAR *arguments, BOOL capture) {
    HANDLE readPipe=NULL,writePipe=NULL;
    SECURITY_ATTRIBUTES sa={sizeof(sa),NULL,TRUE};
    if(capture) {
        if(!CreatePipe(&readPipe,&writePipe,&sa,0)) return 1;
        SetHandleInformation(readPipe,HANDLE_FLAG_INHERIT,0);
    }
    size_t size=wcslen(exe)+wcslen(arguments)+8;
    WCHAR *command=HeapAlloc(GetProcessHeap(),0,size*sizeof(WCHAR));
    swprintf(command,size,L"\"%ls\" %ls",exe,arguments);
    STARTUPINFOW si={0}; PROCESS_INFORMATION pi={0}; si.cb=sizeof(si);
    if(capture) {si.dwFlags=STARTF_USESTDHANDLES;si.hStdOutput=writePipe;si.hStdError=writePipe;si.hStdInput=NULL;}
    BOOL ok=CreateProcessW(exe,command,NULL,NULL,capture,CREATE_NO_WINDOW,NULL,root,&si,&pi);
    HeapFree(GetProcessHeap(),0,command);
    if(writePipe) CloseHandle(writePipe);
    if(!ok) { if(readPipe)CloseHandle(readPipe);logMessage(L"프로그램을 시작하지 못했습니다. 설치 폴더와 파일 권한을 확인해 주세요.");return 1; }
    CloseHandle(pi.hThread);
    if(capture) {
        char input[2048],line[16384]; DWORD received; size_t used=0;
        while(ReadFile(readPipe,input,sizeof(input),&received,NULL)&&received) {
            for(DWORD i=0;i<received;i++) {
                char c=input[i];
                if(c=='\n'||c=='\r') { if(used){line[used]=0;logUTF8(line);used=0;} }
                else if(used<sizeof(line)-1) line[used++]=c;
            }
        }
        if(used){line[used]=0;logUTF8(line);}
        CloseHandle(readPipe);
    }
    WaitForSingleObject(pi.hProcess,INFINITE);
    DWORD code=1;GetExitCodeProcess(pi.hProcess,&code);CloseHandle(pi.hProcess);return code;
}
static BOOL pythonPath(WCHAR *out) {
    join(out,L"runtime\\python\\python.exe");
    if(exists(out))return TRUE;
    HKEY keys[]={HKEY_CURRENT_USER,HKEY_LOCAL_MACHINE};
    for(int i=0;i<2;i++) {
        HKEY key;DWORD length=32760*sizeof(WCHAR),type=0;
        if(RegOpenKeyExW(keys[i],L"Software\\Python\\PythonCore\\3.12\\InstallPath",0,KEY_READ|KEY_WOW64_64KEY,&key)==ERROR_SUCCESS) {
            LONG result=RegQueryValueExW(key,L"ExecutablePath",0,&type,(LPBYTE)out,&length);
            if(result!=ERROR_SUCCESS) {
                length=32700*sizeof(WCHAR);
                result=RegQueryValueExW(key,NULL,0,&type,(LPBYTE)out,&length);
                if(result==ERROR_SUCCESS)wcscat(out,L"python.exe");
            }
            RegCloseKey(key);
            if(result==ERROR_SUCCESS&&exists(out))return TRUE;
        }
    }
    return FALSE;
}
static BOOL verifyInstaller(const WCHAR *path) {
    const char *expected="67b5635e80ea51072b87941312d00ec8927c4db9ba18938f7ad2d27b328b95fb";
    BCRYPT_ALG_HANDLE alg=NULL;BCRYPT_HASH_HANDLE hash=NULL;
    if(BCryptOpenAlgorithmProvider(&alg,BCRYPT_SHA256_ALGORITHM,NULL,0)<0)return FALSE;
    DWORD objLen=0,got=0;BCryptGetProperty(alg,BCRYPT_OBJECT_LENGTH,(PUCHAR)&objLen,sizeof(objLen),&got,0);
    PUCHAR object=HeapAlloc(GetProcessHeap(),0,objLen);BOOL ok=FALSE;
    HANDLE file=CreateFileW(path,GENERIC_READ,FILE_SHARE_READ,NULL,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,NULL);
    if(file!=INVALID_HANDLE_VALUE&&BCryptCreateHash(alg,&hash,object,objLen,NULL,0,0)>=0) {
        BYTE buffer[32768],digest[32];DWORD count;BOOL valid=TRUE;
        while(ReadFile(file,buffer,sizeof(buffer),&count,NULL)&&count)if(BCryptHashData(hash,buffer,count,0)<0){valid=FALSE;break;}
        if(valid&&BCryptFinishHash(hash,digest,32,0)>=0){char hex[65];for(int i=0;i<32;i++)sprintf(hex+i*2,"%02x",digest[i]);hex[64]=0;ok=strcmp(hex,expected)==0;}
    }
    if(file!=INVALID_HANDLE_VALUE)CloseHandle(file);
    if(hash)BCryptDestroyHash(hash);HeapFree(GetProcessHeap(),0,object);BCryptCloseAlgorithmProvider(alg,0);return ok;
}
static DWORD WINAPI worker(LPVOID value) {
    int action=(int)(INT_PTR)value;DWORD code=1;
    WCHAR python[32768],path[32768],args[65536];
    if(action==ACTION_INSTALL) {
        if(!pythonPath(python)) {
            join(path,L"installers\\python-3.12.10-amd64.exe");
            logMessage(L"Python 설치 파일을 확인하고 있습니다…");
            if(!verifyInstaller(path)) {logMessage(L"동봉된 Python 설치 파일을 확인하지 못했습니다. 압축파일을 확인해주세요.");goto done;}
            WCHAR target[32768];join(target,L"runtime\\python");
            swprintf(args,65536,L"/quiet InstallAllUsers=0 Include_launcher=0 Include_test=0 Include_doc=0 Include_tcltk=1 Include_pip=1 Shortcuts=0 AssociateFiles=0 PrependPath=0 TargetDir=\"%ls\"",target);
            logMessage(L"Python을 설치하고 있습니다…");
            code=process(path,args,FALSE);
            if(code!=0&&code!=3010){logMessage(L"Python 설치가 완료되지 않았습니다. 디스크 여유 공간과 설치 권한을 확인해 주세요.");goto done;}
            if(!pythonPath(python)){logMessage(L"Python 설치 위치를 확인하지 못했습니다.");code=1;goto done;}
        }
        join(path,L"tools\\install.py");swprintf(args,65536,L"-u \"%ls\"",path);code=process(python,args,TRUE);
        if(code==0){join(python,L".venv\\Scripts\\python.exe");join(path,L"tools\\configure.py");swprintf(args,65536,L"\"%ls\"",path);process(python,args,TRUE);}
    } else {
        join(python,L".venv\\Scripts\\python.exe");
        if(!exists(python)){logMessage(L"먼저 '패키지 설치'를 눌러 실행 환경을 준비해 주세요.");goto done;}
        if(action==ACTION_SETTINGS) {join(path,L"tools\\configure.py");swprintf(args,65536,L"\"%ls\"",path);code=process(python,args,TRUE);}
        else {
            if(action==ACTION_RUN) {
                join(path,L"data\\settings.json");
                if(!exists(path)){join(path,L"tools\\configure.py");swprintf(args,65536,L"\"%ls\"",path);process(python,args,TRUE);}
            }
            join(path,L"tools\\controller.py");swprintf(args,65536,L"-u \"%ls\" %ls",path,action==ACTION_STOP?L"stop":L"run");
            code=process(python,args,TRUE);
        }
    }
done:
    PostMessageW(mainWindow,MSG_DONE,(WPARAM)action,(LPARAM)code);return 0;
}
static void start(int action) {
    if(action==ACTION_RUN) {running=TRUE;SetWindowTextW(statusLabel,L"실행 환경을 준비하고 있습니다…");}
    else {working=TRUE;SetWindowTextW(statusLabel,action==ACTION_STOP?L"종료하고 있습니다…":action==ACTION_INSTALL?L"Python과 패키지를 설치하고 있습니다…":L"연결 설정을 열었습니다.");}
    controls();HANDLE thread=CreateThread(NULL,0,worker,(LPVOID)(INT_PTR)action,0,NULL);
    if(thread)CloseHandle(thread);else {working=FALSE;if(action==ACTION_RUN)running=FALSE;controls();}
}
static HWND control(const WCHAR *kind,const WCHAR *text,DWORD style,int x,int y,int w,int h,int id) {
    HWND item=CreateWindowExW(0,kind,text,WS_CHILD|WS_VISIBLE|style,x,y,w,h,mainWindow,(HMENU)(INT_PTR)id,GetModuleHandleW(NULL),NULL);
    SendMessageW(item,WM_SETFONT,(WPARAM)normalFont,TRUE);return item;
}
static LRESULT CALLBACK windowProc(HWND hwnd,UINT message,WPARAM wp,LPARAM lp) {
    switch(message) {
    case WM_CREATE:
        mainWindow=hwnd;
        normalFont=CreateFontW(-16,0,0,0,FW_NORMAL,0,0,0,DEFAULT_CHARSET,0,0,CLEARTYPE_QUALITY,0,L"Malgun Gothic");
        titleFont=CreateFontW(-31,0,0,0,FW_BOLD,0,0,0,DEFAULT_CHARSET,0,0,CLEARTYPE_QUALITY,0,L"Segoe UI");
        {HWND title=control(L"STATIC",L"RayTalk",0,28,24,600,45,0);SendMessageW(title,WM_SETFONT,(WPARAM)titleFont,TRUE);}
        control(L"STATIC",L"흉부 X-ray 분석 사이트",0,30,73,630,28,0);
        buttons[0]=control(L"BUTTON",L"패키지 설치",WS_TABSTOP|BS_PUSHBUTTON,28,124,224,50,ID_INSTALL);
        buttons[1]=control(L"BUTTON",L"실행",WS_TABSTOP|BS_DEFPUSHBUTTON,266,124,146,50,ID_RUN);
        buttons[2]=control(L"BUTTON",L"종료",WS_TABSTOP|BS_PUSHBUTTON,426,124,146,50,ID_STOP);
        buttons[3]=control(L"BUTTON",L"연결 설정",WS_TABSTOP|BS_PUSHBUTTON,586,124,106,50,ID_SETTINGS);
        statusLabel=control(L"STATIC",L"처음 사용하는 PC에서는 패키지 설치를 눌러 주세요.",0,30,194,660,30,0);
        logBox=CreateWindowExW(WS_EX_CLIENTEDGE,L"EDIT",L"",WS_CHILD|WS_VISIBLE|WS_VSCROLL|ES_MULTILINE|ES_READONLY|ES_AUTOVSCROLL,28,236,664,260,hwnd,NULL,GetModuleHandleW(NULL),NULL);
        SendMessageW(logBox,WM_SETFONT,(WPARAM)normalFont,TRUE);SendMessageW(logBox,EM_SETLIMITTEXT,500000,0);
        control(L"STATIC",L"설치가 끝나면 연결 설정을 확인하고 실행을 누르세요. 연구 및 교육용 목적 사용",0,30,516,660,28,0);
        controls();return 0;
    case WM_COMMAND:
        if(HIWORD(wp)!=BN_CLICKED)return 0;
        switch(LOWORD(wp)) {case ID_INSTALL:start(ACTION_INSTALL);break;case ID_RUN:start(ACTION_RUN);break;case ID_STOP:start(ACTION_STOP);break;case ID_SETTINGS:start(ACTION_SETTINGS);break;}
        return 0;
    case MSG_LOG:
        {WCHAR *value=(WCHAR*)lp;int len=GetWindowTextLengthW(logBox);SendMessageW(logBox,EM_SETSEL,len,len);SendMessageW(logBox,EM_REPLACESEL,FALSE,(LPARAM)value);SendMessageW(logBox,EM_REPLACESEL,FALSE,(LPARAM)L"\r\n");HeapFree(GetProcessHeap(),0,value);}return 0;
    case MSG_READY:SetWindowTextW(statusLabel,L"RayTalk 실행 중. 브라우저에서 이용할 수 있습니다.");return 0;
    case MSG_DONE:
        if(wp==ACTION_RUN){running=FALSE;SetWindowTextW(statusLabel,lp==0?L"종료되었습니다. 실행 버튼으로 다시 시작할 수 있습니다.":L"실행을 완료하지 못했습니다. 아래 로그를 확인해 주세요.");}
        else {working=FALSE;if(wp==ACTION_INSTALL)SetWindowTextW(statusLabel,lp==0?L"설치 완료 · 연결 설정을 확인한 후 실행해 주세요.":L"설치가 완료되지 않았습니다. 아래 로그를 확인해 주세요.");else if(!running)SetWindowTextW(statusLabel,L"준비되었습니다. 실행 버튼으로 시작해 주세요.");}
        controls();if(closing&&!running&&!working)DestroyWindow(hwnd);return 0;
    case WM_CLOSE:
        if(working){MessageBoxW(hwnd,L"진행 중인 설치 또는 설정 작업을 마친 후 창을 닫아 주세요.",L"RayTalk",MB_OK|MB_ICONINFORMATION);return 0;}
        if(running){if(MessageBoxW(hwnd,L"RayTalk 서버를 종료하고 프로그램을 종료할까요?",L"RayTalk",MB_YESNO|MB_ICONQUESTION)==IDYES){closing=TRUE;start(ACTION_STOP);}return 0;}
        DestroyWindow(hwnd);return 0;
    case WM_DESTROY:DeleteObject(normalFont);DeleteObject(titleFont);PostQuitMessage(0);return 0;
    }
    return DefWindowProcW(hwnd,message,wp,lp);
}
int WINAPI wWinMain(HINSTANCE instance,HINSTANCE previous,LPWSTR command,int show) {
    SetEnvironmentVariableW(L"PYTHONUTF8",L"1");SetEnvironmentVariableW(L"PYTHONIOENCODING",L"utf-8");
    GetModuleFileNameW(NULL,root,32768);WCHAR *slash=wcsrchr(root,L'\\');if(slash)*slash=0;
    WCHAR check[32768];join(check,L"tools\\controller.py");
    if(!exists(check)){MessageBoxW(NULL,L"압축파일의 모든 파일을 같은 폴더에 압축 해제한 뒤 RayTalk.exe를 실행해 주세요.",L"RayTalk",MB_OK|MB_ICONERROR);return 1;}
    HANDLE mutex=CreateMutexW(NULL,TRUE,L"Local\\RayTalkDesktopLauncher1125");
    if(GetLastError()==ERROR_ALREADY_EXISTS){HWND other=FindWindowW(className,NULL);if(other){ShowWindow(other,SW_RESTORE);SetForegroundWindow(other);}CloseHandle(mutex);return 0;}
    WNDCLASSW wc={0};wc.lpfnWndProc=windowProc;wc.hInstance=instance;wc.lpszClassName=className;wc.hCursor=LoadCursorW(NULL,IDC_ARROW);wc.hbrBackground=(HBRUSH)(COLOR_WINDOW+1);wc.hIcon=LoadIconW(instance,MAKEINTRESOURCEW(1));if(!wc.hIcon)wc.hIcon=LoadIconW(NULL,IDI_APPLICATION);RegisterClassW(&wc);
    HWND window=CreateWindowExW(0,className,L"RayTalk",WS_OVERLAPPED|WS_CAPTION|WS_SYSMENU|WS_MINIMIZEBOX,CW_USEDEFAULT,CW_USEDEFAULT,738,610,NULL,NULL,instance,NULL);
    ShowWindow(window,show);UpdateWindow(window);MSG msg;while(GetMessageW(&msg,NULL,0,0)>0){if(!IsDialogMessageW(window,&msg)){TranslateMessage(&msg);DispatchMessageW(&msg);}}
    ReleaseMutex(mutex);CloseHandle(mutex);return 0;
}
