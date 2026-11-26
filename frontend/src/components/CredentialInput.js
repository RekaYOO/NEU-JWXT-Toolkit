import React, { useState } from 'react';
import { EyeInvisibleOutlined, EyeOutlined } from '@ant-design/icons';
import './CredentialInput.css';

export default function CredentialInput({ password = false, icon: Icon, disabled, ...props }) {
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="credential-input">
      {Icon && <Icon aria-hidden="true" />}
      <input {...props} type={password && !revealed ? 'password' : 'text'}
        disabled={disabled} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      {password && (
        <button type="button" disabled={disabled} aria-label={revealed ? '隐藏密码' : '显示密码'}
          onMouseDown={event => event.preventDefault()} onClick={() => setRevealed(value => !value)}>
          {revealed ? <EyeOutlined /> : <EyeInvisibleOutlined />}
        </button>
      )}
    </div>
  );
}
