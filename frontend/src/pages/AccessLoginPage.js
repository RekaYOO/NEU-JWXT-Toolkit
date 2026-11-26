import React, { useState } from 'react';
import { Alert, Button, Card, Form, Typography } from 'antd';
import { LockOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { loginAccessGateway } from '../services/api';
import { commitCredentialAutofill } from '../services/nativeBridge';
import NativeServerSettingsButton from '../components/NativeServerSettingsButton';
import CredentialInput from '../components/CredentialInput';
import './AccessLoginPage.css';

const { Text, Title } = Typography;

const AccessLoginPage = ({ configured, onSuccess }) => {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async ({ accessPassword }) => {
    if (!accessPassword) return;
    setSubmitting(true);
    setError('');
    try {
      await loginAccessGateway(accessPassword);
      await commitCredentialAutofill();
      await onSuccess();
    } catch (requestError) {
      setError(requestError.response?.data?.detail || '验证失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="access-login-page">
      <Card className="access-login-card">
        <div className="access-login-brand">
          <span>NEU</span>
          <SafetyCertificateOutlined />
        </div>
        <Title level={2}>访问教务工具箱</Title>
        <Text type="secondary">
          这是一个私有部署实例，请先验证服务器访问密码。
        </Text>

        {!configured ? (
          <Alert
            className="access-login-alert"
            type="warning"
            showIcon
            message="服务器尚未完成初始化"
            description="请在服务器上重新运行安装脚本并设置访问密码。"
          />
        ) : (
          <form
            name="toolkit-access-login"
            onSubmit={event => {
              event.preventDefault();
              if (!submitting) handleSubmit({ accessPassword: new FormData(event.currentTarget).get('toolkit_access_password') });
            }}
            className="access-login-form ant-form ant-form-vertical"
            autoComplete="on"
          >
            <Form.Item layout="vertical" label="访问密码" htmlFor="toolkit-accessPassword">
              <CredentialInput
                id="toolkit-accessPassword"
                name="toolkit_access_password"
                autoComplete="section-toolkit-access current-password"
                icon={LockOutlined}
                placeholder="输入服务器访问密码"
                password required readOnly={submitting}
              />
            </Form.Item>
            {error && (
              <Alert
                className="access-login-alert"
                type="error"
                showIcon
                message={error}
              />
            )}
            <Button type="primary" htmlType="submit" loading={submitting} block size="large">
              进入工具箱
            </Button>
          </form>
        )}
        <NativeServerSettingsButton />
      </Card>
    </main>
  );
};

export default AccessLoginPage;
