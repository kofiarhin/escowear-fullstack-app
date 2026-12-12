import { Link } from "react-router-dom";
import { policiesStatus } from "../../policies/content";
import "./about.styles.css";

const steps = [
  ["Find your pair", "Browse sneakers and place an order request. We check UK retailer availability for your size."],
  ["Review your quote", "We email a final quote in Ghana cedis that includes the shoes, shipping, duties, taxes and delivery. If the quote expires, request a new one before paying."],
  ["Pay by Mobile Money", "Follow the instructions in your quote, then upload your confirmation and transaction ID on your order page. We verify payment manually before buying your pair."],
  ["Follow your order", "Once the pair is secured, we arrange shipping to Ghana. Delivery timing is confirmed for each order, and you can track its progress online."],
];

export default function About() {
  return (
    <main className="about-page" aria-labelledby="about-heading">
      <header className="about-hero">
        <div className="about-inner">
          <p className="about-kicker">About Escowear</p>
          <h1 id="about-heading">Authentic sneakers.<br />No borders.</h1>
          <p className="about-intro">EscoWear helps shoppers in Ghana access authentic sneakers sourced from approved UK retailers. Explore the collection and find your next pair.</p>
          <Link className="about-action" to="/store">Shop sneakers</Link>
        </div>
      </header>
      <section className="about-inner about-section about-story" aria-labelledby="about-purpose">
        <div>
          <p className="about-kicker">Our story and mission</p>
          <h2 id="about-purpose">Make the distance feel smaller.</h2>
        </div>
        <p>We connect Ghanaian sneaker lovers with UK retail selections, making cross-border sneaker shopping clearer and easier. Our focus is authentic sourcing, clear pricing and communication throughout your order.</p>
      </section>
      <section className="about-process" aria-labelledby="about-process-title">
        <div className="about-inner about-section">
          <p className="about-kicker">From request to delivery</p>
          <h2 id="about-process-title">How Escowear works</h2>
          <ol className="about-steps">
            {steps.map(([title, details]) => (
              <li key={title}>
                <h3>{title}</h3>
                <p>{details}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>
      <section className="about-inner about-section about-story" aria-labelledby="about-expect">
        <div>
          <p className="about-kicker">Our commitment</p>
          <h2 id="about-expect">Know where you stand.</h2>
        </div>
        <div>
          <p>We source from UK retailers, quote in Ghana cedis and keep you updated. Supplier availability can change. If your chosen pair becomes unavailable after payment, we offer an alternative or a full refund if you decline it. Follow your order using Track Order or reply to your order email for help.</p>
          <div className="about-links">
            <Link to="/track-order">Track order</Link>
            {policiesStatus() === "published" && <Link to="/policies">Shop policies</Link>}
          </div>
        </div>
      </section>
      <section className="about-process" aria-labelledby="about-shop">
        <div className="about-inner about-section">
          <h2 id="about-shop">Find your next pair.</h2>
          <Link className="about-action" to="/store">Browse the store</Link>
        </div>
      </section>
    </main>
  );
}
