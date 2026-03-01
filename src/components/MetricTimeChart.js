import { useEffect, useRef } from 'react';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  ResponsiveContainer,
} from 'recharts';

const CustomTooltip = ({ active, payload }) => {
  if (!active || !payload?.length) return null;
  const item = payload[0]?.payload;
  return (
    <div className="metric-tooltip">
      <div className="metric-tooltip-title">{item?.title || 'Video'}</div>
      <div className="metric-tooltip-value">{payload[0]?.value?.toLocaleString()}</div>
      <div className="metric-tooltip-date">{item?.rawDate ? new Date(item.rawDate).toLocaleDateString() : ''}</div>
    </div>
  );
};

export default function MetricTimeChart({ data, metric, onExpand, large = false }) {
  const chartRef = useRef(null);

  const handleDownload = async () => {
    if (!chartRef.current) return;
    const svg = chartRef.current.querySelector('svg');
    if (!svg) return;
    const serializer = new XMLSerializer();
    const svgText = serializer.serializeToString(svg);
    const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${metric || 'chart'}_vs_time.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  useEffect(() => {
    // no-op to keep hook for potential future sizing
  }, []);

  return (
    <div className={`metric-chart ${large ? 'large' : ''}`}>
      <div className="metric-chart-header">
        <span>{metric} vs time</span>
        <div className="metric-chart-actions">
          {!large && (
            <button type="button" onClick={onExpand}>Expand</button>
          )}
          <button type="button" onClick={handleDownload}>Download</button>
        </div>
      </div>
      <div className="metric-chart-body" ref={chartRef}>
        <ResponsiveContainer width="100%" height={large ? 420 : 260}>
          <LineChart data={data} margin={{ top: 10, right: 20, left: 0, bottom: 40 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.08)" />
            <XAxis
              dataKey="name"
              tick={{ fill: 'rgba(255,255,255,0.6)', fontSize: 11 }}
              interval={0}
              angle={-30}
              textAnchor="end"
            />
            <YAxis
              tick={{ fill: 'rgba(255,255,255,0.6)', fontSize: 11 }}
              width={70}
            />
            <Tooltip content={<CustomTooltip />} />
            <Line type="monotone" dataKey="value" stroke="#60a5fa" strokeWidth={2} dot={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
