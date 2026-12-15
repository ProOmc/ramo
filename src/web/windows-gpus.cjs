'use strict';

// Use the 64-bit DXGI dedicated video memory value. Win32_VideoController's
// AdapterRAM is 32-bit; the order of those rows doesn't identify GPU counters.
// Fixed PowerShell source only: no settings, model names or driver data are
// interpolated into a command. No driver SDK or software install required.
const discover = String.raw`
try {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class RamoAdapters {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct Desc {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string Name;
    public uint Vendor, Device, Subsystem, Revision;
    public UIntPtr DedicatedVideo, DedicatedSystem, SharedSystem;
    public uint Low, High, Flags;
  }
  [ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Factory {
    // IDXGIObject, IDXGIFactory methods before IDXGIFactory1.EnumAdapters1
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    void EnumAdapters(); void MakeWindowAssociation(); void GetWindowAssociation();
    void CreateSwapChain(); void CreateSoftwareAdapter();
    [PreserveSig] int EnumAdapters1(uint index, out Adapter adapter);
  }
  [ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Adapter {
    // IDXGIObject, IDXGIAdapter methods before IDXGIAdapter1.GetDesc1
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    void EnumOutputs(); void GetDesc(); void CheckInterfaceSupport();
    [PreserveSig] int GetDesc1(out Desc desc);
  }
  [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid iid, out Factory factory);
  public static IEnumerable<Desc> List() {
    Guid iid = typeof(Factory).GUID;
    Factory factory;
    Marshal.ThrowExceptionForHR(CreateDXGIFactory1(ref iid, out factory));
    try {
      Adapter adapter;
      for (uint index=0; factory.EnumAdapters1(index, out adapter)==0; index++) {
        try {
          Desc desc;
          // DXGI_ADAPTER_FLAG_REMOTE and DXGI_ADAPTER_FLAG_SOFTWARE
          if (adapter.GetDesc1(out desc)==0 && (desc.Flags & 3)==0) yield return desc;
        } finally { Marshal.ReleaseComObject(adapter); }
      }
    } finally { Marshal.ReleaseComObject(factory); }
  }
}
'@
  $adapters = @([RamoAdapters]::List() | ForEach-Object {
    @{ name=$_.Name; luid=('luid_0x{0:x8}_0x{1:x8}' -f $_.High,$_.Low);
       bytes=$_.DedicatedVideo.ToUInt64(); vendor=$_.Vendor }
  })
} catch {
  # E.g. constrained language mode. Names only; don't guess an engine index.
  $adapters = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -and $_.Name -notmatch 'Basic (Display|Render)|Remote Display' } |
    ForEach-Object { @{name=$_.Name} })
}
`;

const counters = String.raw`
$memory = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -ErrorAction SilentlyContinue |
  ForEach-Object { @{name=$_.Name; used=$_.DedicatedUsage} })
$engines = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue |
  ForEach-Object { @{name=$_.Name; load=$_.UtilizationPercentage} })
@{adapters=$adapters; memory=$memory; engines=$engines} | ConvertTo-Json -Compress -Depth 4
`;

function windowsScript(refresh) {
  return '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n' +
    '$ErrorActionPreference = "Stop"\n' + (refresh ? discover : '') + counters;
}

function windowsRows(adapters, { memory = [], engines = [] }) {
  return adapters.filter(a => a?.name).map(({name, luid, bytes, vendor}) => {
    const row = {name, source: 'Windows', id: luid, vendor};
    if (!luid) return row;
    const key = luid.toLowerCase() + '_phys_0';
    // phys_0 occurs on multiple adapters. Always join by the full LUID.
    const samples = memory.filter(m => m.name?.toLowerCase() === key);
    if (Number.isFinite(bytes) && bytes > 0) {
      row.memoryTotal = bytes / 2 ** 20;
      const used = samples.length === 1 ? samples[0].used : null;
      if (Number.isFinite(used) && used >= 0 && used <= bytes) row.memoryUsed = used / 2 ** 20;
    }
    const byEngine = new Map();
    for (const {name, load} of engines) {
      const engine = name?.toLowerCase().replace(/^pid_\d+_/, '');
      if (!engine?.startsWith(key + '_eng_') || !Number.isFinite(load) || load < 0 || load > 100) continue;
      byEngine.set(engine, (byEngine.get(engine) || 0) + load);
    }
    // Task Manager's convention: busiest engine, not a sum across engines.
    if (byEngine.size) row.utilization = Math.min(100, Math.max(...byEngine.values()));
    return row;
  });
}

module.exports = { windowsScript, windowsRows };
