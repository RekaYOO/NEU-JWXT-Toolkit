import { useCallback, useEffect, useRef, useState } from 'react';
import { getFestivalServiceStatus, updateFestivalSettings } from '../services/api';

export default function useFestivalConnection(offline, bindings) {
  const getStatus = bindings?.getFestivalServiceStatus || getFestivalServiceStatus;
  const saveSettings = bindings?.updateFestivalSettings || updateFestivalSettings;
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [savingState, setSavingState] = useState(false);
  const generation = useRef(0);
  const saving = useRef(false);
  const currentProbe = useRef(null);
  const check = useCallback(async () => {
    if (offline || saving.current) return null;
    if (currentProbe.current) return currentProbe.current;
    const current = ++generation.current;
    setBusy(true);
    const request = (async () => {
      try {
        const result = await getStatus();
        if (current !== generation.current) return null;
        setStatus(result);
        return result;
      } catch (error) {
        if (current === generation.current) setStatus(previous => ({
          ...previous,
          service_authenticated: false,
          service_auth_state: 'service_unavailable',
          message: error.message || '创院系统状态核验失败，请重新检测',
        }));
        return null;
      } finally {
        if (current === generation.current) setBusy(false);
      }
    })();
    currentProbe.current = request;
    try { return await request; }
    finally { if (currentProbe.current === request) currentProbe.current = null; }
  }, [offline, getStatus]);
  const change = useCallback(async mode => {
    if (offline || saving.current) return null;
    const current = ++generation.current;
    currentProbe.current = null;
    saving.current = true;
    setSavingState(true);
    setBusy(true);
    try {
      const result = await saveSettings(mode);
      if (current !== generation.current) return null;
      setStatus(result);
    } catch (error) {
      if (current === generation.current) setStatus(previous => ({
        ...previous, message: error.message || '创院线路保存失败，请重新检测',
        service_authenticated: false, service_auth_state: 'service_unavailable',
      }));
      return null;
    } finally {
      if (current === generation.current) {
        saving.current = false;
        setSavingState(false);
        setBusy(false);
      }
    }
    return check();
  }, [check, offline, saveSettings]);
  const block = useCallback(() => {
    generation.current += 1;
    currentProbe.current = null;
    setBusy(false);
    setStatus(previous => ({
      ...previous, service_authenticated: false, service_auth_state: 'campus_network_blocked',
      error_code: 'WEBVPN_CAMPUS_NETWORK_BLOCKED',
      message: '校园网环境下学校 WebVPN 不可用，请将创院线路切换为直连或跟随教务。',
    }));
  }, []);
  const gatewayResult = useCallback(state => {
    const loginRequired = state === 'login_required';
    generation.current += 1;
    currentProbe.current = null;
    setBusy(false);
    setStatus(previous => ({
      ...previous, service_authenticated: false, service_auth_state: state,
      error_code: loginRequired ? 'CXCY_LOGIN_REQUIRED' : 'CXCY_SERVICE_UNAVAILABLE',
      message: loginRequired ? 'WebVPN 已登录，但创院系统仍需认证。已保存的活动仍可查看。' : 'WebVPN 认证已完成，但创院系统暂时不可用；无需重复提交短信，已保存的活动仍可查看。',
    }));
  }, []);
  useEffect(() => {
    saving.current = false;
    setSavingState(false);
    setBusy(false);
    check();
    return () => { generation.current += 1; currentProbe.current = null; };
  }, [check]);
  useEffect(() => {
    if (offline) return undefined;
    const accept = event => {
      if (saving.current) return;
      generation.current += 1;
      currentProbe.current = null;
      setStatus(event.detail);
      setBusy(false);
    };
    const acknowledgePrimary = () => check();
    window.addEventListener('neu-cxcy-connection-status', accept);
    window.addEventListener('neu-auth-recovered', acknowledgePrimary);
    return () => {
      window.removeEventListener('neu-cxcy-connection-status', accept);
      window.removeEventListener('neu-auth-recovered', acknowledgePrimary);
    };
  }, [check, offline]);
  return { status, busy, saving: savingState, check, change, block, gatewayResult };
}
