import { contextBridge, ipcRenderer } from 'electron';

const apiArg = process.argv.find((arg) => arg.startsWith('--api-base-url='));
const apiBaseUrl = apiArg ? apiArg.slice('--api-base-url='.length) : 'http://127.0.0.1:4377';

contextBridge.exposeInMainWorld('hajiriDesk', {
  apiBaseUrl,
  getRuntime: () => ipcRenderer.invoke('hajiri:get-runtime'),
  openDataDir: () => ipcRenderer.invoke('hajiri:open-data-dir'),
  openExternal: (url: string) => ipcRenderer.invoke('hajiri:open-external', url),
  onTraySync: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('hajiri:tray-sync', listener);
    return () => {
      ipcRenderer.removeListener('hajiri:tray-sync', listener);
    };
  },
});
