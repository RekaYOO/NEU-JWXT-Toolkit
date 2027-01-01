import React from 'react';
import {
  Alert, Breadcrumb, Button, Card, Col, Descriptions, Drawer, Empty, Form, Grid, Input, Modal,
  QRCode, Radio, Row, Segmented, Select, Space, Spin, Statistic, Tag, Tooltip, Typography, message,
} from 'antd';
import { DownloadOutlined, EyeOutlined, ReloadOutlined, SearchOutlined, TrophyOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import dayjs from 'dayjs';
import { saveNativeFile } from '../services/nativeBridge';
import { MobileFilterButton, MobileFilterChips, MobileFilterDrawer } from '../components/mobile/MobileUX';
import { DateRangeFields } from '../components/controls/DateFields';
import { ActionGroup } from '../components/controls/ControlLayout';
import { ServiceRouteControl, ServiceAuthNotice, ServiceWebVPNLogin } from '../components/ServiceConnection';

export const sdk = Object.freeze({
  react: React,
  antd: { Alert, Breadcrumb, Button, Card, Col, Descriptions, Drawer, Empty, Form, Grid, Input, Modal, QRCode, Radio, Row, Segmented, Select, Space, Spin, Statistic, Tag, Tooltip, Typography, message },
  icons: { DownloadOutlined, EyeOutlined, ReloadOutlined, SearchOutlined, TrophyOutlined },
  router: { Link }, dates: dayjs, native: { saveNativeFile },
  mobile: { MobileFilterButton, MobileFilterChips, MobileFilterDrawer }, controls: { DateRangeFields, ActionGroup },
  connection: { ServiceRouteControl, ServiceAuthNotice, ServiceWebVPNLogin },
});
