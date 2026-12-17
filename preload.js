
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // Existing application functionality
  quit: () => ipcRenderer.send('quit-app'),

  // Full network diagnostics
  getNetworkDiagnostics: () =>
    ipcRenderer.invoke('get-network-diagnostics'),

  // Wi-Fi signal percentage (number or null)
  getWifiSignalStrength: () =>
    ipcRenderer.invoke('get-wifi-signal-strength')
});
