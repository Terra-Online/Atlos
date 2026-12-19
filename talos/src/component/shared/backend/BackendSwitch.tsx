import { useState } from 'react';
import Modal from '@/component/modal/modal';
import { stripAuthCallback } from '@/component/shared/account/authCallback';
import { useFontRegion } from '@/locale/useFontRegion';
import { canSwitchBackend, isProductionReadOnly, switchBackend } from '@/services/http/backendEnvironment';
import styles from './backendSwitch.module.scss';

export type Surface = 'map' | 'intel' | 'hub';
const explanation = 'PROD 仅可匿名查看公开数据，不能登录、同步进度或提交内容。';
const isolation = '两个环境的本地进度分开保存。切换后仅刷新当前标签页。';
const unavailable = '切换失败。请允许此站点使用浏览器存储后重试。';

export function BackendSwitch({ surface }: { surface: Surface }) {
    const [open, setOpen] = useState(false);
    const [failed, setFailed] = useState(false);
    const label = isProductionReadOnly ? 'PROD 只读' : 'UAT';
    const action = isProductionReadOnly ? '返回 UAT' : '切换到 PROD 只读';
    const privateHub = surface === 'hub' && isProductionReadOnly;
    const hubMessage = '用户中心需要登录。请返回 UAT 查看个人资料和投稿。';
    const fontRef = useFontRegion([{ faces: ['h', 'r'], text: label + (privateHub ? hubMessage + action : '') }]);
    const cancel = () => {
        setOpen(false);
        setFailed(false);
    };
    const confirm = () => {
        if (!switchBackend()) {
            setFailed(true);
            return;
        }
        const url = new URL(window.location.href);
        stripAuthCallback(url);
        window.history.replaceState(window.history.state, '', url);
        window.location.reload();
    };
    return (
        <div lang="zh-CN" ref={fontRef} className="theme-transition-scope">
            <button type="button" className={styles.flag} data-surface={surface} data-readonly={isProductionReadOnly}
                disabled={!canSwitchBackend} aria-haspopup="dialog" title={canSwitchBackend ? action : '仅 Beta 站点可切换环境'}
                onClick={() => setOpen(true)}>
                <span>Beta</span>{label}
            </button>
            {privateHub && <main className={styles.hub}>
                <section>
                    <h1>用户中心</h1>
                    <p>{hubMessage}</p>
                    <button type="button" className={styles.confirm} aria-haspopup="dialog" onClick={() => setOpen(true)}>{action}</button>
                    <a href="/">查看公开地图</a>
                </section>
            </main>}
            <Modal open={open} title={`${action}？`} size="m" showClose={false} scrollFades={false}
                fontRuns={[{ faces: ['h', 'r'], text: explanation + isolation + unavailable + action + '取消' }]}
                onClose={cancel}>
                <div lang="zh-CN" className={styles.body}>
                    <p>{explanation}</p>
                    <p>{isolation}</p>
                    {failed && <p role="alert">{unavailable}</p>}
                    <div className={styles.actions}>
                        <button type="button" className={styles.cancel} onClick={cancel}>取消</button>
                        <button type="button" className={styles.confirm} onClick={confirm}>{action}</button>
                    </div>
                </div>
            </Modal>
        </div>
    );
}
